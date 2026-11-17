import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ContentFilterError, editImage, isAbortError, isAzureImageConfigured } from '@/lib/clients/azure-image'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { checkImage, prepareForImageEdit, prepareImage, readImageInfoWithDigest } from '@/lib/media/image-prep'
import { GENERATED_DIR, GENERATED_DIRS, generatedDir, isInsideMedia, mediaFolderOf } from '@/lib/media/paths'
import { PERSONA_FACE_REFS, TONE_ONLY_CATEGORIES, personaFacePrompt } from '@/lib/media/persona-face'
import { refinePrompt, withRealismGuard } from '@/lib/media/refine'
import { IMAGE_MAX_BYTES, IMAGE_MAX_WIDTH } from '@/lib/media/spec'
import { assetMutationBlocked } from '@/lib/services/media-bindings'
import type { MediaAssetRow } from '@/lib/services/media-manager'
import { getSettings } from '@/lib/settings'
import { nowIso } from '@/lib/time'
import { ORIGINAL_COPY_GUIDE } from '@/lib/original-copy'

export const MAX_VARIATION_ATTEMPTS = 2
const LEASE_MS = 30 * 60_000

/** Atomic, DB-only recovery; invalid timestamps fail closed and immutable files stay untouched. */
export function recoverStuckVariations(assetId?: number): number {
  return getDb().prepare(`UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL
    WHERE variation_token IS NOT NULL AND julianday(variation_started_at)<=julianday(?)
      AND (? IS NULL OR id=?)`)
    .run(new Date(Date.now() - LEASE_MS).toISOString(), assetId ?? null, assetId ?? null).changes
}

export type MediaVariantRow = {
  id: number
  asset_id: number
  source_sha256: string
  sha256: string
  path: string
  created_at: string
  parent_variant_id: number | null
  guide: string | null
}

/** 등록된 변형본 하나를 기준으로 사람이 적은 수정 요청만 반영한다. */
export type VariationRefine = { baseVariantId: number; guide: string }

/** 검사가 찾은 AI 티 — 원본에서 다시 만들 때 이 부분을 피하라고 덧붙인다 */
export type VariationFix = { aiLook: string }

export type VariationOutcome =
  | { status: 'created'; path: string }
  | { status: 'cached'; path: string }
  | { status: 'skipped'; reason: string }
  | { status: 'filtered'; reason: string }
  | { status: 'failed'; reason: string }
  | { status: 'cancelled' }

function sameAsset(before: MediaAssetRow, after: MediaAssetRow | undefined): boolean {
  return !!after && (Object.keys(before) as (keyof MediaAssetRow)[]).every((key) => before[key] === after[key])
}

/** directory 를 주면 파일이 그 폴더(들) 바로 아래에 있어야 한다 */
async function checkFile(filePath: string, checkCurrent: () => void, directory?: string | readonly string[]): Promise<void> {
  checkCurrent()
  const allowed = directory === undefined ? null : (typeof directory === 'string' ? [directory] : directory).map((d) => path.resolve(d))
  if (!isInsideMedia(filePath) || (allowed && !allowed.includes(path.dirname(path.resolve(filePath))))) {
    throw new Error('미디어 저장 폴더 밖의 파일은 사용할 수 없습니다.')
  }
  const real = await fs.realpath(filePath)
  checkCurrent()
  if (!isInsideMedia(real) || (allowed && !allowed.includes(path.dirname(real)))) {
    throw new Error('미디어 저장 폴더 밖으로 연결된 파일은 사용할 수 없습니다.')
  }
  const stat = await fs.stat(filePath)
  checkCurrent()
  if (!stat.isFile()) throw new Error('미디어 파일을 확인할 수 없습니다.')
}

async function verifyImage(filePath: string): Promise<{ ext: 'jpg' | 'png'; sha256: string }> {
  const { info, sha256 } = await readImageInfoWithDigest(filePath)
  const violation = checkImage(info)
  if (violation || info.width > IMAGE_MAX_WIDTH || info.bytes > IMAGE_MAX_BYTES ||
      !['jpeg', 'png'].includes(info.format)) {
    throw new Error(violation ?? '변형 사진이 이미지 규격에 맞지 않습니다.')
  }
  return { ext: info.format === 'jpeg' ? 'jpg' : 'png', sha256 }
}

/** Only the exact asset path and its registered, verified active variant are cache evidence. */
export async function variationPath(assetPath: string): Promise<string | null> {
  return verifiedVariationPath(assetPath)
}

async function verifiedVariationPath(assetPath: string, checkOperation?: () => void): Promise<string | null> {
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE path=?').get(assetPath) as MediaAssetRow | undefined
  if (!asset || asset.path !== assetPath || asset.deleted_at || !['inbox', 'reserved'].includes(asset.status) || asset.kind !== 'image') return null
  const variant = db.prepare('SELECT * FROM media_variants WHERE id=? AND asset_id=?')
    .get(asset.active_variant_id, asset.id) as MediaVariantRow | undefined
  if (!variant || !asset.source_sha256 || variant.source_sha256 !== asset.source_sha256) return null
  const checkCurrent = () => {
    checkOperation?.()
    const current = db.prepare('SELECT * FROM media_assets WHERE id=?').get(asset.id) as MediaAssetRow | undefined
    const registered = db.prepare('SELECT * FROM media_variants WHERE id=?').get(variant.id) as MediaVariantRow | undefined
    if (!sameAsset(asset, current) || !registered || Object.keys(variant).some((key) =>
      variant[key as keyof MediaVariantRow] !== registered[key as keyof MediaVariantRow])) {
      throw new DOMException('사진 정보가 변경됐습니다.', 'AbortError')
    }
  }
  try {
    await checkFile(asset.path, checkCurrent)
    await checkFile(variant.path, checkCurrent, GENERATED_DIRS)
    checkCurrent()
    if (await fileDigest(asset.path) !== variant.source_sha256) return null
    checkCurrent()
    if (await fileDigest(variant.path) !== variant.sha256) return null
    checkCurrent()
    const { ext, sha256 } = await verifyImage(variant.path)
    checkCurrent()
    if (sha256 !== variant.sha256) return null
    if (!(ext === 'jpg' ? ['.jpg', '.jpeg'] : ['.png']).includes(path.extname(variant.path).toLowerCase())) return null
    if (await fileDigest(variant.path) !== variant.sha256) return null
    checkCurrent()
    if (await fileDigest(asset.path) !== variant.source_sha256) return null
    checkCurrent()
    return variant.path
  } catch {
    return null
  }
}

export async function ensureVariation(
  asset: MediaAssetRow,
  opts: { force?: boolean; signal?: AbortSignal; refine?: VariationRefine; fix?: VariationFix } = {},
): Promise<VariationOutcome> {
  const refine = opts.refine
  if (opts.signal?.aborted) return { status: 'cancelled' }
  const db = getDb()
  const token = randomUUID()
  const started = nowIso()
  const startedMs = Date.now()
  // No await before this claim: competing workers cannot both start a paid operation.
  const claim = db.transaction((): MediaAssetRow | VariationOutcome => {
    const current = db.prepare('SELECT * FROM media_assets WHERE id=?').get(asset.id) as MediaAssetRow | undefined
    if (!current || current.deleted_at || current.path !== asset.path) return { status: 'cancelled' }
    if (current.kind !== 'image') return { status: 'skipped', reason: '비디오는 변형하지 않습니다.' }
    if (!['inbox', 'reserved'].includes(current.status)) return { status: 'skipped', reason: '현재 상태에서는 사진을 변형할 수 없습니다.' }
    const blocked = assetMutationBlocked(current.id)
    if (blocked) return { status: 'skipped', reason: blocked }
    const changed = db.prepare(`UPDATE media_assets SET variation_token=?, variation_started_at=?
      WHERE id=? AND variation_token IS ? AND variation_started_at IS ?
        AND (variation_token IS NULL OR julianday(variation_started_at)<=julianday(?))`)
      .run(token, started, current.id, current.variation_token, current.variation_started_at,
        new Date(startedMs - LEASE_MS).toISOString()).changes
    if (changed !== 1) return { status: 'skipped', reason: '이미 사진 변형이 진행 중입니다. 잠시 후 다시 확인해 주세요.' }
    return { ...current, variation_token: token, variation_started_at: started }
  }).immediate()
  if (!('id' in claim)) return claim
  const snapshot = claim
  const controller = new AbortController()
  const signal = controller.signal
  const assertCurrent = () => {
    // A detached late continuation must stop before touching the DB or dispatching more IO.
    signal.throwIfAborted()
    const current = db.prepare('SELECT * FROM media_assets WHERE id=?').get(snapshot.id) as MediaAssetRow | undefined
    if (Date.now() - startedMs >= LEASE_MS || !sameAsset(snapshot, current) || assetMutationBlocked(snapshot.id)) {
      throw new DOMException('사진 정보가 변경됐거나 변형이 취소됐습니다.', 'AbortError')
    }
  }
  let staging: string | undefined
  let output: string | undefined
  let committed = false
  let azureWork: Promise<unknown> | undefined
  const run = async (): Promise<VariationOutcome> => {
    try {
      assertCurrent()
      const settings = getSettings()
      if (!settings.image_variation_enabled) return { status: 'skipped', reason: '설정에서 사진 변형이 꺼져 있습니다.' }
      if (!isAzureImageConfigured()) return { status: 'skipped', reason: '이미지 API 설정을 확인해 주세요.' }
      await checkFile(snapshot.path, assertCurrent)
      assertCurrent()
      const sourceHash = await fileDigest(snapshot.path)
      assertCurrent()
      if (snapshot.source_sha256 !== null && snapshot.source_sha256 !== sourceHash) {
        return { status: 'skipped', reason: '원본 파일이 변경됐습니다. 사진을 다시 검사한 뒤 변형해 주세요.' }
      }
      if (!opts.force && !refine) {
        const cached = await verifiedVariationPath(snapshot.path, assertCurrent)
        assertCurrent()
        if (cached) return { status: 'cached', path: cached }
        if (snapshot.variation_attempts >= MAX_VARIATION_ATTEMPTS) {
          return { status: 'skipped', reason: `변형이 ${snapshot.variation_attempts}회 실패했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.` }
        }
      }
      let inputPath = snapshot.path
      let inputHash = sourceHash
      if (refine) {
        // 대기하는 동안 다른 결과를 골랐다면 사람이 본 사진과 다른 사진을 고치게 된다.
        if (snapshot.active_variant_id !== refine.baseVariantId) {
          return { status: 'skipped', reason: '기다리는 동안 선택된 변형본이 바뀌어 추가 변형을 건너뛰었습니다.' }
        }
        const base = db.prepare('SELECT * FROM media_variants WHERE id=? AND asset_id=?')
          .get(refine.baseVariantId, snapshot.id) as MediaVariantRow | undefined
        if (!base || base.source_sha256 !== sourceHash) {
          return { status: 'skipped', reason: '기준 변형본을 확인할 수 없습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.' }
        }
        await checkFile(base.path, assertCurrent, GENERATED_DIRS)
        assertCurrent()
        if (await fileDigest(base.path) !== base.sha256) {
          return { status: 'skipped', reason: '기준 변형본 파일이 변경됐습니다. 다른 결과를 선택해 주세요.' }
        }
        assertCurrent()
        inputPath = base.path
        inputHash = base.sha256
      }
      await fs.mkdir(GENERATED_DIR, { recursive: true })
      assertCurrent()
      staging = await fs.mkdtemp(path.join(GENERATED_DIR, `.variant-${snapshot.id}-`))
      assertCurrent()
      // Snapshot the input too: the editor never reads a mutable original after preparation.
      const input = path.join(staging, `source${path.extname(inputPath)}`)
      await fs.copyFile(inputPath, input)
      assertCurrent()
      if (await fileDigest(input) !== inputHash) throw new DOMException('입력 파일이 변경됐습니다.', 'AbortError')
      assertCurrent()
      const prepped = await prepareForImageEdit(input, staging)
      assertCurrent()
      await checkFile(prepped.path, assertCurrent, staging)
      assertCurrent()
      // Preparation can be slow. Recheck the original immediately before the paid request.
      if (await fileDigest(snapshot.path) !== sourceHash) throw new DOMException('원본 파일이 변경됐습니다.', 'AbortError')
      assertCurrent()
      // 인물 사진은 페르소나 기준 얼굴로 바꾼다 (persona-face). 추가 변형은 이미 바꾼 변형본에서 고치므로 얼굴을 유지한다
      const personaFace = snapshot.subject === 'person' && !refine
      const references: string[] = []
      if (personaFace) {
        for (const [i, ref] of PERSONA_FACE_REFS.entries()) {
          const copy = path.join(staging, `face-${i}${path.extname(ref)}`)
          await fs.copyFile(ref, copy)
          assertCurrent()
          references.push((await prepareForImageEdit(copy, staging)).path)
          assertCurrent()
        }
      }
      const edited = await editImage({ imagePath: prepped.path,
        prompt: withRealismGuard(refine ? refinePrompt(refine.guide)
          : personaFace ? personaFacePrompt(snapshot.category) : settings.image_variation_prompt, opts.fix?.aiLook),
        ...(references.length ? { referencePaths: references } : {}),
        outDir: staging, outBasename: 'result', signal,
        onWorkSettled: (work) => { azureWork = work.catch(() => {}) },
      })
      assertCurrent()
      await checkFile(edited.path, assertCurrent, staging)
      assertCurrent()
      // 휴대폰 사진처럼 마감한다 — C2PA(AI 생성 표시) 같은 메타데이터도 여기서 지워진다 (image-prep phoneFinish)
      // 원본에서 새로 만든 결과만 구도를 바꾼다 — 추가 변형은 이미 바꾼 변형본에서 고치므로 또 자르지 않는다
      // 기내처럼 배경을 고정한 사진은 톤만 아주 조금 바꾼다
      const tone = !refine && snapshot.subject === 'person' && TONE_ONLY_CATEGORIES.has(snapshot.category ?? '')
      const fitted = await prepareImage(edited.path, staging, { phone: true, reframe: !refine, tone })
      assertCurrent()
      await checkFile(fitted.path, assertCurrent, staging)
      assertCurrent()
      const { ext, sha256: hash } = await verifyImage(fitted.path)
      assertCurrent()
      // 변형본은 원본이 들어온 폴더 이름의 하위 폴더에 (generated/inbox · generated/inbox_person)
      const outDir = generatedDir(mediaFolderOf(snapshot))
      await fs.mkdir(outDir, { recursive: true })
      const finalPath = path.join(outDir, `asset-${snapshot.id}-${sourceHash}-${hash}-${randomUUID()}.${ext}`)
      await fs.rename(fitted.path, finalPath)
      output = finalPath
      assertCurrent()
      if (await fileDigest(finalPath) !== hash) throw new Error('등록 전에 변형 파일이 변경됐습니다.')
      assertCurrent()
      if (await fileDigest(snapshot.path) !== sourceHash) throw new DOMException('원본 파일이 변경됐습니다.', 'AbortError')
      assertCurrent()
      db.transaction(() => {
        assertCurrent()
        const variant = db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path, created_at,
          parent_variant_id, guide) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(snapshot.id, sourceHash, hash, finalPath, nowIso(), refine?.baseVariantId ?? null, refine?.guide ?? null)
        const activated = db.prepare(`UPDATE media_assets SET active_variant_id=?, source_sha256=?,
          variation_attempts=0, note=NULL, variation_token=NULL, variation_started_at=NULL,
          persona_remake=${personaFace ? 0 : 'persona_remake'}
          WHERE id=? AND variation_token=? AND path=? AND status=? AND deleted_at IS NULL
            AND active_variant_id IS ? AND source_sha256 IS ?`)
          .run(variant.lastInsertRowid, sourceHash, snapshot.id, token, snapshot.path, snapshot.status,
            snapshot.active_variant_id, snapshot.source_sha256)
        if (activated.changes !== 1) throw new DOMException('사진 정보가 변경됐습니다.', 'AbortError')
      }).immediate()
      committed = true
      return { status: 'created', path: finalPath }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) return { status: 'cancelled' }
      const filtered = error instanceof ContentFilterError
      if (refine) {
        // 기존 변형본이 그대로 등록돼 있으므로 자동 재시도 한도와 카드의 실패 표시는 건드리지 않는다.
        try { assertCurrent() } catch { return { status: 'cancelled' } }
        return {
          status: filtered ? 'filtered' : 'failed',
          reason: filtered
            ? 'Azure 안전 필터에 막혔습니다. 수정 요청을 바꿔 다시 시도해 주세요.'
            : '추가 변형에 실패했습니다. 잠시 후 다시 시도해 주세요.',
        }
      }
      const reason = filtered
        ? 'Azure 안전 필터에 막혔습니다. 다른 사진을 선택해 주세요.'
        : '사진 변형에 실패했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.'
      const counted = db.transaction(() => {
        try { assertCurrent() } catch { return false }
        db.prepare(`UPDATE media_assets SET variation_attempts=?, note=? WHERE id=? AND variation_token=?`)
          .run(filtered ? MAX_VARIATION_ATTEMPTS : Math.min(snapshot.variation_attempts + 1, MAX_VARIATION_ATTEMPTS),
            reason, snapshot.id, token)
        return true
      }).immediate()
      return counted ? { status: filtered ? 'filtered' : 'failed', reason } : { status: 'cancelled' }
    } finally {
      // Azure's public promise can reject before its mkdir/writes finish. The outer race
      // still releases the caller on cancellation/deadline while this continuation waits.
      if (azureWork) await azureWork
      // Registered variants and another operation's staging are never disposable.
      if (output && !committed) await fs.unlink(output).catch(() => {})
      if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
    }
  }
  const cancel = () => controller.abort(new DOMException('사진 변형이 취소됐습니다.', 'AbortError'))
  let onStop: () => void = () => {}
  const stopped = new Promise<VariationOutcome>((resolve) => {
    // A timeout during post-commit cleanup must not disguise or delete a committed result.
    onStop = () => resolve(committed && output ? { status: 'created', path: output } : { status: 'cancelled' })
    signal.addEventListener('abort', onStop, { once: true })
  })
  const timer = setTimeout(cancel, Math.max(0, LEASE_MS - (Date.now() - startedMs)))
  opts.signal?.addEventListener('abort', cancel, { once: true })
  if (opts.signal?.aborted) cancel()
  try {
    // FS/decoder promises need not support AbortSignal. The caller still has a finite lifetime.
    return await Promise.race([run(), stopped])
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', cancel)
    signal.removeEventListener('abort', onStop)
    // Synchronous invalidation lets a queued successor claim while the old IO is still hung.
    db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?')
      .run(snapshot.id, token)
  }
}

export { ORIGINAL_COPY_GUIDE }

/**
 * 인물 없음 사진을 AI 변형 없이 게시용으로 등록한다 — 원본을 1440px·JPEG 로 다시 저장해 위치·기기 같은
 * 메타데이터를 지운 사본을 변형본 자리에 둔다. 보이는 사진은 원본과 같다. Azure 를 부르지 않는다.
 *
 * 인물 사진은 받지 않는다 (사용자가 정한 것) — 인물 사진은 다른 사람이 찍힌 원본이라 얼굴을 바꿔 쓴다.
 * 등록 경로·검증은 AI 변형본과 같아서 게시 직전 확인(해시·규격)을 그대로 거친다.
 */
export async function applyOriginalCopy(asset: MediaAssetRow): Promise<VariationOutcome> {
  const db = getDb()
  const token = randomUUID()
  const started = nowIso()
  const claim = db.transaction((): MediaAssetRow | VariationOutcome => {
    const current = db.prepare('SELECT * FROM media_assets WHERE id=?').get(asset.id) as MediaAssetRow | undefined
    if (!current || current.deleted_at || current.path !== asset.path) return { status: 'cancelled' }
    if (current.kind !== 'image') return { status: 'skipped', reason: '사진만 쓸 수 있습니다.' }
    if (current.subject !== 'scene') return { status: 'skipped', reason: '인물 없음 사진만 원본 그대로 쓸 수 있습니다. 인물 사진은 변형본을 만드세요.' }
    if (current.screen_state === 'blocked') return { status: 'skipped', reason: '격리된 사진입니다. 검사를 통과한 뒤에 쓸 수 있습니다.' }
    if (!['inbox', 'reserved'].includes(current.status)) return { status: 'skipped', reason: '현재 상태에서는 바꿀 수 없습니다.' }
    const blocked = assetMutationBlocked(current.id)
    if (blocked) return { status: 'skipped', reason: blocked }
    const changed = db.prepare(`UPDATE media_assets SET variation_token=?, variation_started_at=?
      WHERE id=? AND variation_token IS NULL`).run(token, started, current.id).changes
    if (changed !== 1) return { status: 'skipped', reason: '이 사진은 지금 변형 중입니다. 끝난 뒤에 다시 시도하세요.' }
    return { ...current, variation_token: token, variation_started_at: started }
  }).immediate()
  if (!('id' in claim)) return claim
  const snapshot = claim
  const assertCurrent = () => {
    const current = db.prepare('SELECT * FROM media_assets WHERE id=?').get(snapshot.id) as MediaAssetRow | undefined
    if (!sameAsset(snapshot, current) || assetMutationBlocked(snapshot.id)) throw new DOMException('사진 정보가 변경됐습니다.', 'AbortError')
  }
  let staging: string | undefined
  let output: string | undefined
  let committed = false
  try {
    await checkFile(snapshot.path, assertCurrent)
    const sourceHash = await fileDigest(snapshot.path)
    assertCurrent()
    if (snapshot.source_sha256 !== null && snapshot.source_sha256 !== sourceHash) {
      return { status: 'skipped', reason: '원본 파일이 변경됐습니다. 사진을 다시 검사한 뒤 사용해 주세요.' }
    }
    await fs.mkdir(GENERATED_DIR, { recursive: true })
    staging = await fs.mkdtemp(path.join(GENERATED_DIR, `.original-${snapshot.id}-`))
    const input = path.join(staging, `source${path.extname(snapshot.path)}`)
    await fs.copyFile(snapshot.path, input)
    if (await fileDigest(input) !== sourceHash) throw new DOMException('입력 파일이 변경됐습니다.', 'AbortError')
    const fitted = await prepareImage(input, staging, { reencode: true })
    await checkFile(fitted.path, assertCurrent, staging)
    const { ext, sha256: hash } = await verifyImage(fitted.path)
    const outDir = generatedDir(mediaFolderOf(snapshot))
    await fs.mkdir(outDir, { recursive: true })
    const finalPath = path.join(outDir, `asset-${snapshot.id}-${sourceHash}-${hash}-original-${randomUUID()}.${ext}`)
    await fs.rename(fitted.path, finalPath)
    output = finalPath
    if (await fileDigest(finalPath) !== hash) throw new Error('등록 전에 사본 파일이 변경됐습니다.')
    if (await fileDigest(snapshot.path) !== sourceHash) throw new DOMException('원본 파일이 변경됐습니다.', 'AbortError')
    db.transaction(() => {
      assertCurrent()
      const variant = db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path, created_at, parent_variant_id, guide)
        VALUES (?, ?, ?, ?, ?, NULL, ?)`).run(snapshot.id, sourceHash, hash, finalPath, nowIso(), ORIGINAL_COPY_GUIDE)
      const activated = db.prepare(`UPDATE media_assets SET active_variant_id=?, source_sha256=?, variation_attempts=0, note=NULL,
        variation_token=NULL, variation_started_at=NULL
        WHERE id=? AND variation_token=? AND path=? AND status=? AND deleted_at IS NULL AND active_variant_id IS ?`)
        .run(variant.lastInsertRowid, sourceHash, snapshot.id, token, snapshot.path, snapshot.status, snapshot.active_variant_id)
      if (activated.changes !== 1) throw new DOMException('사진 정보가 변경됐습니다.', 'AbortError')
    }).immediate()
    committed = true
    return { status: 'created', path: finalPath }
  } catch (error) {
    if (isAbortError(error)) return { status: 'cancelled' }
    return { status: 'failed', reason: error instanceof Error ? error.message : '원본 사본을 만들지 못했습니다.' }
  } finally {
    if (output && !committed) await fs.unlink(output).catch(() => {})
    if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
    db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?').run(snapshot.id, token)
  }
}
