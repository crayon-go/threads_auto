/**
 * 변형본이 생긴 사진을 폴더로 정리한다 (2026-11-13 사용자).
 *   원본   media/inbox(_person)/x.jpg      → media/origin/inbox(_person)/x.jpg
 *   변형본 media/generated/asset-….jpg      → media/generated/inbox(_person)/asset-….jpg (새 변형본은 처음부터 여기)
 * inbox 에는 아직 변형하지 않은 사진만 남는다. 영상·이미지 생성(studio) 파일은 옮기지 않는다.
 *
 * 지키는 것
 * - 파일과 DB 경로(media_assets.path · media_variants.path · post_media.local_path/generated_path)를 함께 바꾼다.
 * - 아직 안 올라간 글에 붙은 사진은 옮기지 않는다 — 글의 내용 지문에 경로가 들어 있어 옮기면 '내용 변경' 으로 다시
 *   승인받게 된다. 글이 올라간 뒤 다음 정리(미디어 스캔, 10분마다)에서 옮긴다.
 * - 변형·게시·생성 중인 사진은 건드리지 않는다 — 변형과 같은 잠금(variation_token)을 쥐고 옮긴다.
 * - 옮기다 실패하면 옮긴 파일을 되돌린다. 옮긴 직후 서버가 꺼져 DB 만 예전 경로면, 새 폴더에서 해시가 같은 파일을 찾아 고친다.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { GENERATED_DIR, INBOX_DIR, INBOX_PERSON_DIR, generatedDir, mediaFolderOf, originDir, uniquePath, type MediaFolder } from '@/lib/media/paths'
import { assetMutationBlocked } from '@/lib/services/media-bindings'
import { nowIso } from '@/lib/time'

type AssetRow = { id: number; path: string; kind: string; subject: string | null; source_sha256: string | null; used_by_post_id: number | null; variation_token: string | null }
type VariantRow = { id: number; path: string; sha256: string }
type Move = { kind: 'source' | 'variant'; id: number; from: string; to: string }

const directChild = (file: string, dir: string) => path.dirname(path.resolve(file)) === path.resolve(dir)
const inInbox = (file: string) => directChild(file, INBOX_DIR) || directChild(file, INBOX_PERSON_DIR)
/** 예전 변형본 — generated 바로 아래의 asset-… (studio-… 는 이미지 생성 결과라 그대로 둔다) */
const legacyVariant = (file: string) => directChild(file, GENERATED_DIR) && path.basename(file).startsWith('asset-')
const exists = (file: string) => fs.access(file).then(() => true, () => false)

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
  const asset = db.prepare('SELECT id, path, kind, subject, source_sha256, used_by_post_id, variation_token FROM media_assets WHERE id=?')
    .get(assetId) as AssetRow | undefined
  if (!asset || asset.kind !== 'image') return 'nothing'
  const variants = db.prepare('SELECT id, path, sha256 FROM media_variants WHERE asset_id=? ORDER BY id').all(assetId) as VariantRow[]
  if (!variants.length) return 'nothing'
  const folder: MediaFolder = mediaFolderOf(asset)

  // 1) 지난번에 옮기다 꺼진 것 — 파일은 새 폴더에 있는데 DB 가 예전 경로
  const repaired: Move[] = []
  const movedSource = inInbox(asset.path) ? await findMoved(asset.path, originDir(folder), asset.source_sha256) : null
  if (movedSource) repaired.push({ kind: 'source', id: asset.id, from: asset.path, to: movedSource })
  for (const v of variants) {
    const moved = legacyVariant(v.path) ? await findMoved(v.path, generatedDir(folder), v.sha256) : null
    if (moved) repaired.push({ kind: 'variant', id: v.id, from: v.path, to: moved })
  }

  // 2) 이번에 옮길 것
  const planned: Move[] = []
  if (inInbox(asset.path) && !movedSource) {
    planned.push({ kind: 'source', id: asset.id, from: asset.path, to: await uniquePath(originDir(folder), path.basename(asset.path)) })
  }
  for (const v of variants) {
    if (!legacyVariant(v.path) || repaired.some((r) => r.id === v.id && r.kind === 'variant')) continue
    planned.push({ kind: 'variant', id: v.id, from: v.path, to: await uniquePath(generatedDir(folder), path.basename(v.path)) })
  }
  if (!planned.length && !repaired.length) return 'nothing'

  // 3) 변형과 같은 잠금을 쥔다 — 그 사이 변형·게시·생성이 이 사진을 건드리지 못한다
  const token = `move:${randomUUID()}`
  const claimed = db.transaction(() => {
    const current = db.prepare('SELECT id, path, kind, subject, source_sha256, used_by_post_id, variation_token FROM media_assets WHERE id=?')
      .get(assetId) as AssetRow | undefined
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
    logWarn('media', `사진 #${assetId} 을 정리 폴더로 옮기지 못해 되돌렸습니다`, { error: error instanceof Error ? error.message : String(error) })
    return 'skipped'
  } finally {
    db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?').run(assetId, token)
  }
}

/** 정리할 사진을 모두 훑는다 (미디어 스캔 때·변형이 끝난 뒤) */
export async function organizeMediaFolders(limit = 500): Promise<{ moved: number; skipped: number }> {
  const db = getDb()
  const ids = (db.prepare(`SELECT DISTINCT a.id FROM media_assets a JOIN media_variants v ON v.asset_id=a.id
      WHERE a.kind='image' AND (a.path LIKE @inbox OR a.path LIKE @person OR v.path LIKE @generated)
      ORDER BY a.id LIMIT @limit`)
    .all({ inbox: `${INBOX_DIR}${path.sep}%`, person: `${INBOX_PERSON_DIR}${path.sep}%`, generated: `${GENERATED_DIR}${path.sep}asset-%`, limit }) as { id: number }[])
    .map((r) => r.id)
  let moved = 0
  let skipped = 0
  for (const id of ids) {
    const r = await organizeAsset(id)
    if (r === 'moved') moved++
    else if (r === 'skipped') skipped++
  }
  if (moved) logInfo('media', `변형본이 있는 사진 ${moved}장을 origin·generated 하위 폴더로 정리했습니다${skipped ? ` (글에 붙어 있거나 작업 중인 ${skipped}장은 다음에)` : ''}`)
  return { moved, skipped }
}
