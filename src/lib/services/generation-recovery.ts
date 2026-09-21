import { logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import type { PostRow } from '@/lib/services/queue'
import { nowIso, parseDbTime } from '@/lib/time'

/** Reclaim interrupted generation using only local, atomic database changes. */
export function recoverStuckGeneration(olderThanMinutes = 30): number {
  if (!Number.isFinite(olderThanMinutes) || olderThanMinutes < 0) return 0
  const db = getDb()
  const now = Date.now()
  const cutoff = now - olderThanMinutes * 60_000
  let manualCheck = 0
  const recovered = db.transaction(() => {
    const posts = db.prepare(`SELECT * FROM posts WHERE generation_token IS NOT NULL
      AND status NOT IN ('publishing', 'published') AND publication_uncertain=0
      AND NOT (COALESCE(threads_container_id, '') <> '' AND COALESCE(container_fingerprint, '') = '')`)
      .all() as PostRow[]
    const reclaim = db.prepare(`UPDATE posts SET generation_token=NULL, generation_started_at=NULL,
      content_revision=content_revision+1, status=@status, scheduled_at=@schedule,
      error=@error, attempt_count=0, publish_checked_at=NULL, updated_at=@now
      WHERE id=@id AND generation_token=@token AND content_revision=@revision
        AND generation_started_at IS @started AND status NOT IN ('publishing', 'published')
        AND publication_uncertain=0
        AND NOT (COALESCE(threads_container_id, '') <> '' AND COALESCE(container_fingerprint, '') = '')`)
    const release = db.prepare(`UPDATE media_assets SET status='inbox', used_by_post_id=NULL
      WHERE used_by_post_id=? AND status='reserved'
        AND NOT EXISTS (SELECT 1 FROM post_media
          WHERE post_id=media_assets.used_by_post_id
            AND (asset_id=media_assets.id OR local_path=media_assets.path OR generated_path=media_assets.path))`)
    let recovered = 0
    for (const post of posts) {
      const started = parseDbTime(post.generation_started_at)
      // Unreliable lease timestamps cannot prove freshness; use the last local update.
      const since = started && started.getTime() <= now ? started : parseDbTime(post.updated_at)
      if (!since || since.getTime() > now) {
        manualCheck++
        continue
      }
      if (since.getTime() >= cutoff) continue
      const schedule = parseDbTime(post.scheduled_at)
      const hasText = Boolean(post.text.trim())
      const result = reclaim.run({
        id: post.id, token: post.generation_token, revision: post.content_revision,
        started: post.generation_started_at, status: hasText ? 'pending' : 'draft',
        error: hasText
          ? '본문 생성이 중단되어 기존 본문을 보존했습니다. 내용을 확인하거나 다시 생성해 주세요.'
          : '본문 생성이 중단되어 빈 초안으로 복구했습니다. 본문을 다시 생성해 주세요.',
        // A missed slot must not become eligible for automatic generation again.
        schedule: schedule && schedule.getTime() > now ? post.scheduled_at : null,
        now: nowIso(),
      })
      if (result.changes !== 1) continue
      release.run(post.id)
      recovered++
    }
    return recovered
  })()
  if (recovered || manualCheck) {
    logWarn('generator', `중단된 본문 생성 ${recovered}건을 복구했습니다.` +
      (manualCheck ? ` 생성 시각을 확인할 수 없는 ${manualCheck}건은 수동 확인이 필요합니다.` : ''),
    { recovered, manualCheck })
  }
  return recovered
}
