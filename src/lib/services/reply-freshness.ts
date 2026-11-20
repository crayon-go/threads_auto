/**
 * 답글은 그 시각에 맞게 — 밤에 만든 답글을 아침에 올리지 않는다 (2026-11-10 사용자).
 *
 * 실제로 있었던 일: 밤에 받은 '이뻥' 에 "고마워 이제 진짜 폰 내려놓고 자러 갈게" 라고 썼다. 이게 낮에 올라가면 이상하다.
 * 그래서
 * 1. 게시 가능 시간 밖에서는 댓글을 모으고 판정만 하고, 초안은 만들지 않는다 (jobs.ts checkReplies)
 * 2. 오늘 게시 시작 전에 만들어 두고 못 올린 자동 답글은 아침에 올리지 않고 취소한 뒤 다시 만든다 (여기)
 * 3. 대기열도 그런 답글은 건너뛴다 (background-work.ts claimPublish) — 08:00 타이머가 다시 만들기보다 먼저 올리지 않게
 * 4. 자동 게시 중에 못 올리고 2시간이 지나 승인 대기로 떨어진 AI 답글도 사람에게 묻지 않고 다시 만든다
 *    (2026-11-20: 게시가 멈춘 사이 아침 답글 5개가 승인 대기에 남았다. 본글은 stale-refresh 가 이미 알아서 한다)
 */
import { getDb } from '@/lib/db'
import { logInfo } from '@/lib/activity-log'
import { msUntilActiveHours } from '@/lib/services/background-work'
import { STALE_REVIEW_MESSAGE } from '@/lib/services/publication-policy'
import { cancelReplyDrafts } from '@/lib/services/reply-safety'
import { getSettings } from '@/lib/settings'
import { seoulDateKey, seoulToUtc, toIso } from '@/lib/time'

/** 오늘 게시가 열린 시각 (UTC ISO). 지금이 게시 가능 시간 밖이면 null */
export function todayOpenedAt(now = new Date()): string | null {
  if (msUntilActiveHours(now)) return null
  return toIso(seoulToUtc(seoulDateKey(now), getSettings().active_hours_start, 0))
}

/**
 * 오늘 열리기 전에 만든 AI 답글 중 아직 안 올라간 것, 그리고 자동 게시 중 시간이 지나 승인 대기로 떨어진 AI 답글을
 * 취소하고, 그 댓글을 다시 초안 대상으로 돌린다
 */
export function refreshOvernightReplies(now = new Date()): number {
  const opened = todayOpenedAt(now)
  if (!opened) return 0
  const settings = getSettings()
  const automatic = settings.reply_auto_publish && settings.reply_auto_draft ? 1 : 0
  const db = getDb()
  const stale = db.prepare(`SELECT id, reply_to_threads_id FROM posts
    WHERE type='reply' AND generated_by='ai' AND publish_started_at IS NULL
      AND publication_uncertain=0 AND threads_container_id IS NULL AND reply_to_threads_id IS NOT NULL
      AND ((status='approved' AND julianday(COALESCE(content_checked_at, created_at)) < julianday(@opened))
        OR (@automatic=1 AND status='pending' AND error=@stale AND publish_requested_at IS NULL))`)
    .all({ opened, automatic, stale: STALE_REVIEW_MESSAGE }) as { id: number; reply_to_threads_id: string }[]
  let refreshed = 0
  for (const row of stale) {
    db.transaction(() => {
      const r = cancelReplyDrafts(row.reply_to_threads_id, '못 올리고 시간이 지난 답글이라 지금 시각에 맞게 다시 만듭니다.', row.id)
      if (!r.cancelled) return
      db.prepare(`UPDATE posts SET publish_requested_at=NULL, publish_request_revision=NULL, publish_request_auto=0 WHERE id=?`).run(row.id)
      db.prepare(`UPDATE incoming_replies SET status='new', replied_post_id=NULL, draft_outcome=NULL, draft_error=NULL
        WHERE replied_post_id=? AND status IN ('new','drafted')`).run(row.id)
      refreshed++
    }).immediate()
  }
  if (refreshed) logInfo('replies', `못 올리고 시간이 지난 답글 ${refreshed}개를 지금 시각에 맞게 다시 만듭니다`)
  return refreshed
}
