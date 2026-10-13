import { getDb } from '@/lib/db'
import { runtimeWork } from './menu-work'

export type MenuWorkStatus = Record<string, string>

/** Counts only actual queued/running work; approval backlog and incomplete sync are not jobs. */
export function menuWorkStatus(): MenuWorkStatus {
  const db = getDb()
  const out: MenuWorkStatus = {}
  const posts = db.prepare(`SELECT type,
    SUM(publish_requested_at IS NOT NULL OR status='publishing') AS publishing,
    SUM(generation_token IS NOT NULL AND julianday(generation_started_at)>=julianday('now','-30 minutes')) AS generating
    FROM posts GROUP BY type`).all() as { type: string; publishing: number; generating: number }[]
  const replyPublishing = posts.filter((p) => p.type === 'reply').reduce((n, p) => n + p.publishing, 0)
  const postPublishing = posts.filter((p) => p.type !== 'reply').reduce((n, p) => n + p.publishing, 0)
  const postGenerating = posts.filter((p) => p.type !== 'reply').reduce((n, p) => n + p.generating, 0)
  const replyGenerating = posts.filter((p) => p.type === 'reply').reduce((n, p) => n + p.generating, 0)
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n
  const drafts = count('SELECT COUNT(*) AS n FROM incoming_replies WHERE draft_requested_at IS NOT NULL OR draft_started_at IS NOT NULL')
  const batches = count("SELECT COUNT(*) AS n FROM candidate_batches WHERE finished_at IS NULL AND julianday(created_at)>=julianday('now','-30 minutes')")
  const studio = count("SELECT COUNT(*) AS n FROM studio_jobs WHERE status IN ('queued','running')")
  if (replyPublishing) out['/my-replies'] = out['/reply-queue'] = `답글 게시 ${replyPublishing}개 (게시 중·간격 대기 포함)`
  if (postPublishing) out['/posts'] = `게시 ${postPublishing}개 (게시 중·대기 포함)`
  const add = (menu: string, label: string) => { out[menu] = out[menu] ? `${out[menu]} · ${label}` : label }
  if (postGenerating || batches) add('/queue', `본문 생성 ${postGenerating + batches}개`)
  if (postPublishing) add('/queue', `게시 ${postPublishing}개`)
  if (drafts || replyGenerating) {
    add('/replies', `답글 초안 생성 ${drafts + replyGenerating}개`)
    add('/reply-queue', `답글 초안 생성 ${drafts + replyGenerating}개`)
  }
  if (studio) out['/studio'] = `이미지 생성 ${studio}개`
  const runtime = runtimeWork()
  if (runtime.comments) add('/replies', '댓글 수집 중')
  if (runtime.metrics) add('/analytics', '지표 수집 중')
  if (runtime.scan) add('/media', '폴더 스캔 중')
  if (globalThis.__threadsAutoScreenRun?.running) add('/media', '사진 검사 중')
  if (globalThis.__threadsAutoCategorizing) add('/media', '사진 분류 중')
  const variations = globalThis.__threadsAutoVariationQueue?.jobs.size ?? 0
  if (variations) add('/media', `사진 변형 ${variations}개 (진행·대기 포함)`)
  return out
}
