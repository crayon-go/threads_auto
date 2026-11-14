/**
 * 사진의 일부를 모자이크한다 (2026-11-14 사용자).
 *
 * 본인이 아닌 이름(명찰·사원증·@태그)이 읽혀 격리된 사진을, 사람이 가릴 곳을 직접 골라 살린다.
 * 위치를 AI 로 찾지 않는다 — 작은 명찰의 좌표는 자주 빗나가고, 사람이 사진을 보고 고르면 비용이 들지 않는다.
 *
 * - 원본 파일 자체를 바꾼다. 인물 사진은 이 원본에서 얼굴 변형본을 만들므로, 변형본에도 모자이크가 남는다.
 * - 바꾸기 전 원본은 media/origin/before-mosaic 에 한 벌 남긴다 (완전 삭제 때 같이 지운다).
 * - 파일이 바뀌면 recheck 가 해시를 새로 적고 검사 대기·변형본 해제·미게시 글 재확인을 처리한다. 그 뒤 바로 다시 검사한다.
 * - 변형·게시·생성 중인 사진은 건드리지 않는다 — 변형과 같은 잠금(variation_token)을 쥐고 바꾼다.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp, { type OverlayOptions } from 'sharp'
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { MOSAIC_BACKUP_DIR, isInsideMedia, mosaicBackupPrefix } from '@/lib/media/paths'
import { assetMutationBlocked } from '@/lib/services/media-bindings'
import { assetLifecycleError, recheck, type MediaAssetRow } from '@/lib/services/media-manager'
import { nowIso } from '@/lib/time'

/** 사진 안의 상자. 화면에 보이는 방향(EXIF 회전 반영) 기준, 가로·세로를 0~1 로 나눈 값 */
export type MosaicRect = { x: number; y: number; w: number; h: number }

export const MAX_MOSAIC_RECTS = 20

/** 값이 이상한 상자는 버리지 않고 실패시킨다 — 사람이 고른 곳이 조용히 빠지면 이름이 그대로 남는다 */
export function normalizeRects(input: unknown): MosaicRect[] | string {
  if (!Array.isArray(input) || input.length === 0) return '가릴 곳을 하나 이상 고르세요.'
  if (input.length > MAX_MOSAIC_RECTS) return `한 번에 ${MAX_MOSAIC_RECTS}곳까지 가릴 수 있습니다.`
  const out: MosaicRect[] = []
  for (const r of input) {
    const v = r as Record<string, unknown>
    const nums = [v?.x, v?.y, v?.w, v?.h]
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return '가릴 곳의 좌표가 올바르지 않습니다.'
    const [x, y, w, h] = nums as number[]
    const x0 = Math.min(1, Math.max(0, x))
    const y0 = Math.min(1, Math.max(0, y))
    const x1 = Math.min(1, Math.max(0, x + w))
    const y1 = Math.min(1, Math.max(0, y + h))
    if (x1 - x0 < 0.002 || y1 - y0 < 0.002) return '가릴 곳이 너무 작습니다. 조금 더 크게 끌어 주세요.'
    out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
  }
  return out
}

/** 모자이크 칸 크기. 긴 변의 1/90 (1080px 사진이면 12px) — 명찰 글자 한 줄이 두세 칸에 뭉개진다 */
export function mosaicBlock(width: number, height: number): number {
  return Math.max(6, Math.round(Math.max(width, height) / 90))
}

/** 원본 바이트 → 모자이크한 바이트. 형식(JPEG·PNG)은 그대로 둔다. */
export async function renderMosaic(source: Buffer, rects: MosaicRect[]): Promise<{ bytes: Buffer; format: 'jpeg' | 'png' }> {
  const meta = await sharp(source).metadata()
  if (meta.format !== 'jpeg' && meta.format !== 'png') throw new Error('JPEG·PNG 사진만 모자이크할 수 있습니다.')
  // 화면에 보이는 방향으로 먼저 돌려 둔다 — 좌표가 그 방향 기준이다
  const { data: oriented, info } = await sharp(source).rotate().toBuffer({ resolveWithObject: true })
  const W = info.width
  const H = info.height
  const block = mosaicBlock(W, H)
  const pieces: OverlayOptions[] = []
  for (const r of rects) {
    const left = Math.min(W - 1, Math.floor(r.x * W))
    const top = Math.min(H - 1, Math.floor(r.y * H))
    const width = Math.max(1, Math.min(W - left, Math.ceil(r.w * W)))
    const height = Math.max(1, Math.min(H - top, Math.ceil(r.h * H)))
    const small = await sharp(oriented)
      .extract({ left, top, width, height })
      .resize(Math.max(1, Math.round(width / block)), Math.max(1, Math.round(height / block)), { fit: 'fill' })
      .png()
      .toBuffer()
    const input = await sharp(small).resize(width, height, { kernel: 'nearest', fit: 'fill' }).png().toBuffer()
    pieces.push({ input, left, top })
  }
  const out = sharp(oriented).composite(pieces)
  const bytes = meta.format === 'jpeg' ? await out.jpeg({ quality: 90 }).toBuffer() : await out.png().toBuffer()
  return { bytes, format: meta.format }
}

export async function mosaicAsset(assetId: number, input: unknown): Promise<{ ok: boolean; message: string }> {
  const rects = normalizeRects(input)
  if (typeof rects === 'string') return { ok: false, message: rects }
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
  if (!asset || asset.deleted_at) return { ok: false, message: '사진을 찾을 수 없습니다.' }
  if (asset.kind !== 'image') return { ok: false, message: '사진만 모자이크할 수 있습니다.' }
  // 글에 붙은 사진은 글의 내용 지문이 파일에 묶여 있다 — 글에서 빼고 하거나, 올라간 사진은 그대로 둔다
  if (asset.status !== 'inbox' || asset.used_by_post_id !== null) return { ok: false, message: '글에 쓰이지 않은 사진만 모자이크할 수 있습니다.' }
  if (!isInsideMedia(asset.path)) return { ok: false, message: 'media/ 안의 사진만 바꿀 수 있습니다.' }
  const lifecycle = assetLifecycleError(assetId)
  if (lifecycle) return { ok: false, message: lifecycle }

  const token = `mosaic:${randomUUID()}`
  const claimed = db.transaction(() => {
    const current = db.prepare('SELECT path, source_sha256, status, used_by_post_id, variation_token, deleted_at FROM media_assets WHERE id=?')
      .get(assetId) as Pick<MediaAssetRow, 'path' | 'source_sha256' | 'status' | 'used_by_post_id' | 'variation_token' | 'deleted_at'> | undefined
    if (!current || current.deleted_at || current.path !== asset.path || current.source_sha256 !== asset.source_sha256
      || current.status !== 'inbox' || current.used_by_post_id !== null || current.variation_token || assetMutationBlocked(assetId)) return false
    return db.prepare('UPDATE media_assets SET variation_token=?, variation_started_at=? WHERE id=? AND variation_token IS NULL')
      .run(token, nowIso(), assetId).changes === 1
  }).immediate()
  if (!claimed) return { ok: false, message: '사진이 변형·게시 중이거나 방금 바뀌었습니다. 잠시 뒤 다시 하세요.' }

  const tmp = path.join(path.dirname(asset.path), `.${path.basename(asset.path)}.mosaic-${randomUUID()}.tmp`)
  try {
    const source = await fs.readFile(asset.path)
    const sha = await fileDigest(asset.path)
    if (!asset.source_sha256 || sha !== asset.source_sha256) {
      return { ok: false, message: '원본 파일이 등록된 것과 다릅니다. 다시 검사한 뒤 하세요.' }
    }
    const { bytes } = await renderMosaic(source, rects)
    // 바꾸기 전 원본을 한 벌 남긴다 — 같은 원본으로 두 번 하면 이미 있는 사본을 둔다
    await fs.mkdir(MOSAIC_BACKUP_DIR, { recursive: true })
    const backup = path.join(MOSAIC_BACKUP_DIR, `${mosaicBackupPrefix(assetId)}${sha.slice(0, 12)}${path.extname(asset.path).toLowerCase()}`)
    await fs.copyFile(asset.path, backup, fs.constants.COPYFILE_EXCL).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e
    })
    // 같은 폴더에 쓰고 이름만 바꾼다 — 쓰다 꺼져도 원본이 반쯤 덮이지 않는다 (점으로 시작해 스캔도 건너뛴다)
    await fs.writeFile(tmp, bytes, { flag: 'wx' })
    const held = db.prepare('SELECT variation_token FROM media_assets WHERE id=?').get(assetId) as { variation_token: string | null } | undefined
    if (held?.variation_token !== token) return { ok: false, message: '사진 상태가 바뀌어 모자이크를 반영하지 않았습니다.' }
    await fs.rename(tmp, asset.path)
  } catch (error) {
    logWarn('media', `모자이크 실패 #${assetId}`, { error: error instanceof Error ? error.message : String(error) })
    return { ok: false, message: `모자이크하지 못했습니다: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    await fs.unlink(tmp).catch(() => {})
    db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?').run(assetId, token)
  }

  // 파일이 바뀌었다 — 해시를 새로 적고 검사 대기로 돌린다 (변형본 해제·미게시 글 재확인 포함)
  const checked = await recheck(assetId)
  logInfo('media', `모자이크: #${assetId} ${rects.length}곳`, { filename: asset.filename })
  if (!checked.ok) return { ok: false, message: `모자이크했지만 다시 확인하지 못했습니다: ${checked.message}` }
  const fresh = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow
  try {
    const { screenAsset } = await import('@/lib/services/media-screener')
    const out = await screenAsset(fresh)
    return out.state === 'blocked'
      ? { ok: true, message: `모자이크했지만 검사에서 다시 걸렸습니다: ${out.reason ?? '사유 없음'}` }
      : { ok: true, message: '모자이크하고 다시 검사해 통과했습니다.' }
  } catch (error) {
    return { ok: true, message: `모자이크했습니다. 검사는 다음 회차에 합니다 (${error instanceof Error ? error.message : String(error)}).` }
  }
}

/** 완전 삭제한 사진의 모자이크 전 사본을 지운다. 실패해도 삭제를 막지 않는다 */
export async function removeMosaicBackups(assetId: number): Promise<void> {
  const prefix = mosaicBackupPrefix(assetId)
  const names = await fs.readdir(MOSAIC_BACKUP_DIR).catch(() => [] as string[])
  for (const name of names) {
    if (name.startsWith(prefix)) await fs.unlink(path.join(MOSAIC_BACKUP_DIR, name)).catch(() => {})
  }
}
