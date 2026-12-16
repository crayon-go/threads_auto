/**
 * Threads 에 올라간 사진을 media/uploaded 로 옮긴다 (2026-12-14 사용자: "업로드한 거는 업로드 완료 폴더로, 나머지는 inbox 에 그대로").
 *   원본   media/inbox/x.jpg → media/uploaded/x.jpg   (게시가 끝난 사진만)
 *   사본   어디에 있든 media/.posting 으로            (예전 폴더에 남은 게시용 사본)
 *
 * 지키는 것
 * - 파일과 DB 경로(media_assets.path · media_variants.path · post_media.local_path/generated_path)를 함께 바꾼다.
 * - 아직 안 올라간 글에 붙은 사진은 옮기지 않는다 — 글의 내용 지문에 경로가 들어 있다.
 * - 게시·삭제 중인 사진은 건드리지 않는다 — 같은 잠금(variation_token)을 쥐고 옮긴다.
 * - 옮기다 실패하면 옮긴 파일을 되돌린다. 옮긴 직후 서버가 꺼져 DB 만 예전 경로면, 새 폴더에서 해시가 같은 파일을 찾아 고친다.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { GENERATED_DIR, UPLOADED_DIR, uniquePath } from '@/lib/media/paths'
import { assetMutationBlocked } from '@/lib/services/media-bindings'
import { nowIso } from '@/lib/time'

type AssetRow = { id: number; path: string; kind: string; status: string; category: string | null; source_sha256: string | null; used_by_post_id: number | null; variation_token: string | null; deleted_at: string | null }
type VariantRow = { id: number; path: string; sha256: string }
type Move = { kind: 'source' | 'variant'; id: number; from: string; to: string }

const directChild = (file: string, dir: string) => path.dirname(path.resolve(file)) === path.resolve(dir)
const exists = (file: string) => fs.access(file).then(() => true, () => false)
const ASSET_SQL = 'SELECT id, path, kind, status, category, source_sha256, used_by_post_id, variation_token, deleted_at FROM media_assets WHERE id=?'

/** 아직 안 올라간 글(초안·승인 대기·승인·실패)에 붙어 있나 */
function usedByOpenPost(asset: AssetRow): boolean {
  return !!getDb().prepare(`SELECT 1 FROM posts p WHERE p.status NOT IN ('published','rejected')
      AND (p.id=@used OR EXISTS (SELECT 1 FROM post_media m WHERE m.post_id=p.id
        AND (m.asset_id=@id OR m.local_path=@path OR m.generated_path IN (SELECT path FROM media_variants WHERE asset_id=@id))))
    LIMIT 1`).get({ used: asset.used_by_post_id ?? -1, id: asset.id, path: asset.path })
}

/** 옮긴 직후 꺼져 DB 만 예전 경로로 남은 파일을 새 폴더에서 찾는다 (해시가 같을 때만) */
async function findMoved(file: string, dir: string, sha: string | null): Promise<string | null> {
  if (!sha || await exists(file)) return null
  const candidate = path.join(dir, path.basename(file))
  return await fileDigest(candidate).then((h) => h === sha ? candidate : null, () => null)
}

function updatePaths(moves: Move[]): void {
  const db = getDb()
  for (const m of moves) {
    if (m.kind === 'source') db.prepare('UPDATE media_assets SET path=? WHERE id=? AND path=?').run(m.to, m.id, m.from)
    else db.prepare('UPDATE media_variants SET path=? WHERE id=? AND path=?').run(m.to, m.id, m.from)
    db.prepare('UPDATE post_media SET local_path=? WHERE local_path=?').run(m.to, m.from)
    db.prepare('UPDATE post_media SET generated_path=? WHERE generated_path=?').run(m.to, m.from)
  }
}

/**
 * 사진 하나를 정리한다.
 * @returns moved 옮겼다 · skipped 지금은 못 옮긴다(다음에) · nothing 옮길 것이 없다
 */
export async function organizeAsset(assetId: number): Promise<'moved' | 'skipped' | 'nothing'> {
  const db = getDb()
  const asset = db.prepare(ASSET_SQL).get(assetId) as AssetRow | undefined
  // 쿠팡 상품·후킹 이미지는 media/coupang 에 둔다 — 업로드 완료는 사용자가 넣은 사진만 (2026-12-16: 게시 직후 정리가 쿠팡 이미지까지 옮겼다)
  if (!asset || asset.deleted_at || asset.category === 'coupang') return 'nothing'
  const variants = db.prepare('SELECT id, path, sha256 FROM media_variants WHERE asset_id=? ORDER BY id').all(assetId) as VariantRow[]
  const posted = asset.status === 'used'

  // 1) 지난번에 옮기다 꺼진 것 — 파일은 새 폴더에 있는데 DB 가 예전 경로
  const repaired: Move[] = []
  const movedSource = posted && !directChild(asset.path, UPLOADED_DIR) ? await findMoved(asset.path, UPLOADED_DIR, asset.source_sha256) : null
  if (movedSource) repaired.push({ kind: 'source', id: asset.id, from: asset.path, to: movedSource })
  for (const v of variants) {
    const moved = !directChild(v.path, GENERATED_DIR) ? await findMoved(v.path, GENERATED_DIR, v.sha256) : null
    if (moved) repaired.push({ kind: 'variant', id: v.id, from: v.path, to: moved })
  }

  // 2) 이번에 옮길 것
  const planned: Move[] = []
  if (posted && !directChild(asset.path, UPLOADED_DIR) && !movedSource) {
    planned.push({ kind: 'source', id: asset.id, from: asset.path, to: await uniquePath(UPLOADED_DIR, path.basename(asset.path)) })
  }
  for (const v of variants) {
    if (directChild(v.path, GENERATED_DIR) || repaired.some((r) => r.id === v.id && r.kind === 'variant')) continue
    planned.push({ kind: 'variant', id: v.id, from: v.path, to: await uniquePath(GENERATED_DIR, path.basename(v.path)) })
  }
  if (!planned.length && !repaired.length) return 'nothing'

  // 3) 같은 잠금을 쥔다 — 그 사이 게시·삭제가 이 사진을 건드리지 못한다
  const token = `move:${randomUUID()}`
  const claimed = db.transaction(() => {
    const current = db.prepare(ASSET_SQL).get(assetId) as AssetRow | undefined
    if (!current || current.path !== asset.path || current.variation_token || assetMutationBlocked(assetId) || usedByOpenPost(current)) return false
    return db.prepare('UPDATE media_assets SET variation_token=?, variation_started_at=? WHERE id=? AND variation_token IS NULL')
      .run(token, nowIso(), assetId).changes === 1
  }).immediate()
  if (!claimed) return 'skipped'

  const done: Move[] = []
  const undo = async () => {
    for (const m of done.reverse()) await fs.rename(m.to, m.from).catch(() => {})
  }
  try {
    for (const m of planned) {
      if (!await exists(m.from)) continue
      await fs.mkdir(path.dirname(m.to), { recursive: true })
      if (await exists(m.to)) throw new Error(`옮길 자리에 이미 파일이 있습니다: ${m.to}`)
      await fs.rename(m.from, m.to)
      done.push(m)
    }
    const committed = db.transaction(() => {
      const held = db.prepare('SELECT variation_token FROM media_assets WHERE id=?').get(assetId) as { variation_token: string | null } | undefined
      if (held?.variation_token !== token) return false
      updatePaths([...repaired, ...done])
      return true
    }).immediate()
    if (!committed) { await undo(); return 'skipped' }
    return done.length || repaired.length ? 'moved' : 'nothing'
  } catch (error) {
    await undo()
    logWarn('media', `사진 #${assetId} 을 옮기지 못해 되돌렸습니다`, { error: error instanceof Error ? error.message : String(error) })
    return 'skipped'
  } finally {
    db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?').run(assetId, token)
  }
}

/** 정리할 사진을 모두 훑는다 (미디어 스캔 때·게시가 끝난 뒤) */
export async function organizeMediaFolders(limit = 500): Promise<{ moved: number; skipped: number }> {
  const db = getDb()
  const ids = (db.prepare(`SELECT id FROM media_assets a WHERE deleted_at IS NULL AND category IS NOT 'coupang' AND (
        (status='used' AND path NOT LIKE @uploaded)
        OR EXISTS (SELECT 1 FROM media_variants v WHERE v.asset_id=a.id AND v.path NOT LIKE @posting))
      ORDER BY id LIMIT @limit`)
    .all({ uploaded: `${UPLOADED_DIR}${path.sep}%`, posting: `${GENERATED_DIR}${path.sep}%`, limit }) as { id: number }[])
    .map((r) => r.id)
  let moved = 0
  let skipped = 0
  for (const id of ids) {
    const r = await organizeAsset(id)
    if (r === 'moved') moved++
    else if (r === 'skipped') skipped++
  }
  if (moved) logInfo('media', `사진 ${moved}장을 정리했습니다 (올라간 사진은 media/uploaded 로)${skipped ? ` — 글에 붙어 있거나 작업 중인 ${skipped}장은 다음에` : ''}`)
  return { moved, skipped }
}
