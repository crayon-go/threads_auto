import { getDb } from '@/lib/db'
import { releasePostAssets } from '@/lib/services/media-bindings'
import type { PostRow } from '@/lib/services/queue'
import { nowIso } from '@/lib/time'
import { replySyncBlockReason } from '@/lib/services/reply-sync'
import { replyLevel } from '@/lib/services/reply-level'

type Target = {
  threads_reply_id: string; parent_reply_id: string | null; root_post_id: number | null
  status: string; is_spam: number; hidden_at: string | null; hide_status: string | null
  is_reply_owned_by_me: number; replied_post_id: number | null; caution_reason: string | null
  gone_at: string | null
}

/** Incoming owned children are evidence even if the local target status was reset. */
export function hasObservedOwnedAnswer(threadId: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM incoming_replies child
    JOIN incoming_replies target ON target.threads_reply_id=child.parent_reply_id
      AND target.root_post_id=child.root_post_id
    WHERE target.threads_reply_id=? AND child.is_reply_owned_by_me=1 LIMIT 1`).get(threadId)
}

export function replyPublishBlockReason(post: PostRow, opts: { checkCollection?: boolean } = {}): string | null {
  if (post.type !== 'reply') return null
  const db = getDb()
  const target = db.prepare('SELECT * FROM incoming_replies WHERE threads_reply_id=?').get(post.reply_to_threads_id) as Target | undefined
  if (!target || target.replied_post_id !== post.id || target.status !== 'drafted' ||
      target.root_post_id !== post.parent_post_id || target.is_reply_owned_by_me) {
    return '답글 대상이나 초안 연결이 변경됐습니다. 댓글 관리에서 다시 확인하세요.'
  }
  const root = db.prepare("SELECT threads_media_id FROM posts WHERE id=? AND status='published'").get(target.root_post_id) as { threads_media_id: string } | undefined
  if (!root?.threads_media_id) return '원글의 게시 정보를 확인할 수 없어 답글을 중단했습니다.'
  if (target.gone_at) return 'Threads에서 지워진 댓글이라 답글을 게시하지 않습니다.'
  if (target.caution_reason) return '주의 댓글(만남·연락처·신상 질문·정체 의심)이라 답글을 게시하지 않습니다.'
  if (replyLevel(target) !== 'comment') return '대댓글에는 답글을 게시하지 않습니다. 하트만 눌러 주세요.'
  return conversationBlockReason(target.threads_reply_id) ??
    (opts.checkCollection === false ? null : replySyncBlockReason(target.root_post_id))
}

export function conversationBlockReason(threadId: string): string | null {
  const db = getDb()
  // An answered ancestor is normal in a continuing conversation; only block this target.
  if (hasObservedOwnedAnswer(threadId)) return 'Threads에서 이미 답변한 댓글입니다. 추가 답글은 게시하지 않습니다.'
  const seen = new Set<string>()
  let cursor: string | null = threadId
  while (cursor) {
    if (seen.has(cursor) || seen.size >= 100) return '대화 연결을 확인할 수 없어 답글을 중단했습니다.'
    seen.add(cursor)
    const item = db.prepare('SELECT * FROM incoming_replies WHERE threads_reply_id=?').get(cursor) as Target | undefined
    if (item) {
      if (item.status === 'ignored' || item.is_spam || item.hidden_at ||
          (item.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(item.hide_status))) {
        return '이 댓글 또는 상위 댓글에 대한 응답을 중단했습니다. 예약 답글은 게시하지 않습니다.'
      }
      cursor = item.parent_reply_id
    } else {
      const ours = db.prepare('SELECT reply_to_threads_id FROM posts WHERE threads_media_id=?').get(cursor) as { reply_to_threads_id: string | null } | undefined
      cursor = ours?.reply_to_threads_id ?? null
    }
  }
  return null
}

/** Cancel locally before any remote hide request. A dispatched/unknown publication is never reset. */
export function cancelReplyDrafts(threadId: string, reason: string, onlyPostId?: number): { cancelled: number; unconfirmed: number } {
  const db = getDb()
  return db.transaction(() => {
    const rows = db.prepare(`WITH RECURSIVE conversation(id) AS (
      SELECT ?
      UNION SELECT i.threads_reply_id FROM incoming_replies i JOIN conversation c ON i.parent_reply_id=c.id
      UNION SELECT p.threads_media_id FROM posts p JOIN conversation c ON p.reply_to_threads_id=c.id WHERE p.threads_media_id IS NOT NULL
    ) SELECT p.* FROM posts p WHERE p.type='reply' AND p.reply_to_threads_id IN (SELECT id FROM conversation)`)
      .all(threadId) as PostRow[]
    let cancelled = 0
    let unconfirmed = 0
    for (const post of rows) {
      if (onlyPostId !== undefined && post.id !== onlyPostId) continue
      if (post.status === 'published') continue
      if (post.publication_uncertain || (post.threads_container_id && !post.container_fingerprint)) { unconfirmed++; continue }
      if (post.status === 'rejected') continue
      const result = db.prepare(`UPDATE posts SET status='rejected', error=?, content_revision=content_revision+1,
        generation_token=NULL, generation_started_at=NULL, updated_at=?
        WHERE id=? AND status<>'published' AND publication_uncertain=0`)
        .run(reason, nowIso(), post.id)
      if (result.changes) { releasePostAssets(post.id); cancelled++ }
    }
    return { cancelled, unconfirmed }
  }).immediate()
}

export function cancellationNote(result: { cancelled: number; unconfirmed: number }): string {
  return (result.cancelled ? ` 예약 답글 ${result.cancelled}개를 취소했습니다.` : '') +
    (result.unconfirmed ? ` 이미 전송 중이거나 결과가 불명확한 ${result.unconfirmed}개는 취소를 확정할 수 없습니다. Threads에서 확인하세요.` : '')
}
