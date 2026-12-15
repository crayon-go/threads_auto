/**
 * 패션 쿠팡글에 상품 대표 사진(모델 착용컷)을 붙인다 (2026-12-03 사용자 승인 — 처음(11/07)엔 본글은 글만, 사진은 링크 카드로였다).
 * 사진 글이 글만인 글보다 30% 더 읽혔고(11/17~ 평균 712 vs 541), 쿠팡글은 228 로 가장 덜 읽혔다. 수익은 링크 클릭에서 나오니
 * 쿠팡글이 더 읽히게 한다. 효과는 링크 꼬리표 클릭으로 잰다 (report.ts coupangClickRates).
 *
 * 게시 단계는 첨부를 사진 보관함(media_assets)·변형본(media_variants)으로만 확인하므로 거기에 넣는다. 다만
 * category='coupang'(subject 는 비움 — 표의 제약이 person·scene 만 받는다), 상태 reserved 로 넣어 게시 후보·검사·자동 분류·
 * 사진 메뉴에는 섞이지 않는다 (listAssets 등에서 뺀다).
 * 파일은 media/coupang/ 에 둔다. 상품을 바꾸면 이전 사진의 행과 파일을 지운다.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { SQL_NOW } from '@/lib/time'

/** 쿠팡 상품 사진 표시 — media_assets.category */
export const COUPANG_CATEGORY = 'coupang'
export const coupangMediaDir = () => path.join(process.cwd(), 'media', 'coupang')
const ALLOWED = /^https:\/\/(?:[a-z0-9.-]+\.coupangcdn\.com|ads-partners\.coupang\.com)\//

export type PreparedPhoto = { path: string; sha256: string; bytes: number }

/** 상품 사진을 받아 JPEG(폭 1080 이하)로 media/coupang/ 에 둔다. 못 받으면 null — 쿠팡글은 글만으로 쓴다 */
export async function prepareCoupangPhoto(imageUrl: string | undefined, fetcher: typeof fetch = fetch): Promise<PreparedPhoto | null> {
  if (!imageUrl || !ALLOWED.test(imageUrl)) return null
  try {
    const res = await fetcher(imageUrl, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const jpeg = await sharp(Buffer.from(await res.arrayBuffer()), { limitInputPixels: 40_000_000 })
      .rotate().resize(1080, 1080, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer()
    const meta = await sharp(jpeg).metadata()
    if (!meta.width || meta.width < 320) throw new Error(`사진이 너무 작습니다 (${meta.width ?? '?'}px)`)
    await fs.mkdir(coupangMediaDir(), { recursive: true })
    const file = path.join(coupangMediaDir(), `coupang-${Date.now().toString(36)}-${createHash('sha256').update(jpeg).digest('hex').slice(0, 10)}.jpg`)
    await fs.writeFile(file, jpeg)
    return { path: file, sha256: createHash('sha256').update(jpeg).digest('hex'), bytes: jpeg.length }
  } catch (error) {
    logWarn('coupang', '상품 사진을 받지 못해 쿠팡글을 글만으로 씁니다', { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * 리스트형 글의 상품 사진 셋을 흰 바탕에 나란히 붙인다 (2026-12-14). 후킹 이미지가 이 사진에서 나온다 — 못 만들면 이 사진을 그대로 올린다.
 * @returns 붙인 사진. 받은 사진이 둘 미만이면 null
 */
export async function collagePhotos(photos: PreparedPhoto[]): Promise<PreparedPhoto | null> {
  if (photos.length < 2) return null
  const cell = 600
  const tiles = await Promise.all(photos.map((p) => sharp(p.path).resize(cell - 40, cell - 40, { fit: 'contain', background: '#ffffff' }).toBuffer()))
  const jpeg = await sharp({ create: { width: cell * tiles.length, height: cell, channels: 3, background: '#ffffff' } })
    .composite(tiles.map((input, i) => ({ input, left: i * cell + 20, top: 20 })))
    .jpeg({ quality: 88 }).toBuffer()
  const sha256 = createHash('sha256').update(jpeg).digest('hex')
  // 받은 상품 사진과 같은 폴더(media/coupang)에 둔다
  const file = path.join(path.dirname(photos[0].path), `coupang-set-${Date.now().toString(36)}-${sha256.slice(0, 10)}.jpg`)
  await fs.writeFile(file, jpeg)
  return { path: file, sha256, bytes: jpeg.length }
}

/**
 * 글에 상품 사진을 붙인다 — 부르는 쪽의 트랜잭션 안에서 부른다. 이 글에 붙어 있던 쿠팡 사진은 지운다.
 * photo 가 null 이면 사진만 떼고 글만으로 둔다. 지운 사진 파일 경로를 돌려준다 (트랜잭션 뒤에 지운다).
 */
export function bindCoupangPhoto(postId: number, photo: PreparedPhoto | null, alt: string): string[] {
  const db = getDb()
  const old = db.prepare(`SELECT a.id, a.path FROM post_media m JOIN media_assets a ON a.id=m.asset_id
    WHERE m.post_id=? AND a.category=?`).all(postId, COUPANG_CATEGORY) as { id: number; path: string }[]
  db.prepare('DELETE FROM post_media WHERE post_id=?').run(postId)
  for (const a of old) {
    db.prepare('UPDATE media_assets SET active_variant_id=NULL WHERE id=?').run(a.id)
    db.prepare('DELETE FROM media_variants WHERE asset_id=?').run(a.id)
    db.prepare('DELETE FROM media_assets WHERE id=?').run(a.id)
  }
  if (!photo) {
    db.prepare(`UPDATE posts SET media_type='TEXT', threads_container_id=NULL, container_fingerprint=NULL WHERE id=?`).run(postId)
    return old.map((a) => a.path)
  }
  const asset = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, bytes, status, used_by_post_id, screen_state, screen_reason,
      source_sha256, subject, category, region, created_at)
    VALUES (?, ?, 'image', ?, 'reserved', ?, 'skipped', '쿠팡 상품 사진', ?, NULL, ?, 'unknown', ${SQL_NOW})`)
    .run(path.basename(photo.path), photo.path, photo.bytes, postId, photo.sha256, COUPANG_CATEGORY).lastInsertRowid)
  const variant = Number(db.prepare('INSERT INTO media_variants (asset_id, source_sha256, sha256, path) VALUES (?, ?, ?, ?)')
    .run(asset, photo.sha256, photo.sha256, photo.path).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variant, asset)
  db.prepare(`INSERT INTO post_media (post_id, kind, local_path, generated_path, asset_id, variant_id, source_sha256, media_sha256, alt_text, position)
    VALUES (?, 'image', ?, ?, ?, ?, ?, ?, ?, 0)`).run(postId, photo.path, photo.path, asset, variant, photo.sha256, photo.sha256, alt.slice(0, 200))
  db.prepare(`UPDATE posts SET media_type='IMAGE', threads_container_id=NULL, container_fingerprint=NULL WHERE id=?`).run(postId)
  return old.map((a) => a.path)
}

export async function removeFiles(paths: string[]): Promise<void> {
  for (const p of paths) await fs.unlink(p).catch(() => {})
}
