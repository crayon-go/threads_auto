/**
 * 댓글의 단계 — 답글을 달 댓글인가, 보여 주기만 할 대댓글인가.
 *
 * 내 글(원글·이어쓰기)에 직접 달린 것만 '댓글' 이고 한 번 답글을 단다. 우리 답글이나 다른
 * 사람 댓글 밑에 달린 것은 '대댓글' 이다 — 보여 주기만 하고 답하지 않는다. 대화를 끝없이 이어 가면
 * 답글이 사람 대신 대화하는 티가 나고, 한 사람에게 계속 매달리는 계정처럼 보인다.
 *
 * 이어쓰기는 posts 에 self_thread 로 있거나(앱에서 게시), Threads 에서 직접 이어 쓴 경우
 * 원글(또는 다른 이어쓰기)에 달린 내 답글로만 보인다. 둘 다 이어쓰기로 본다.
 */
import { getDb } from '@/lib/db'

export type ReplyLevel = 'comment' | 'follow_up'

export type ReplyNode = { threads_reply_id: string; parent_reply_id: string | null; is_reply_owned_by_me: number }

export type ReplyLookup = {
  rootMediaId: string | null
  incoming: (id: string) => ReplyNode | undefined
  /** 게시 완료된 우리 게시물의 type (post/reply/self_thread) */
  ownPostType: (id: string) => string | undefined
}

/** 순환 참조나 끊긴 사슬에서 멈추기 위한 상한. 실제 이어쓰기는 몇 개뿐이다. */
const MAX_DEPTH = 20

export function isSelfThreadNode(id: string, look: ReplyLookup, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false
  const type = look.ownPostType(id)
  if (type) return type === 'self_thread'
  const row = look.incoming(id)
  if (!row?.is_reply_owned_by_me) return false
  if (!row.parent_reply_id || row.parent_reply_id === look.rootMediaId) return true
  return isSelfThreadNode(row.parent_reply_id, look, depth + 1)
}

/** 부모가 없으면(목업·오래된 기록) 원글에 단 댓글로 본다. */
export function levelOf(row: Pick<ReplyNode, 'parent_reply_id'>, look: ReplyLookup): ReplyLevel {
  const parent = row.parent_reply_id
  if (!parent || parent === look.rootMediaId) return 'comment'
  return isSelfThreadNode(parent, look) ? 'comment' : 'follow_up'
}

export function dbReplyLookup(rootPostId: number | null): ReplyLookup {
  const db = getDb()
  const root = rootPostId
    ? db.prepare('SELECT threads_media_id FROM posts WHERE id=?').get(rootPostId) as { threads_media_id: string | null } | undefined
    : undefined
  const incoming = db.prepare(`SELECT threads_reply_id,parent_reply_id,is_reply_owned_by_me FROM incoming_replies
    WHERE threads_reply_id=? AND root_post_id IS ?`)
  const own = db.prepare("SELECT type FROM posts WHERE threads_media_id=? AND status='published' LIMIT 1")
  return {
    rootMediaId: root?.threads_media_id ?? null,
    incoming: (id) => incoming.get(id, rootPostId) as ReplyNode | undefined,
    ownPostType: (id) => (own.get(id) as { type: string } | undefined)?.type,
  }
}

export function replyLevel(row: Pick<ReplyNode, 'parent_reply_id'> & { root_post_id: number | null }): ReplyLevel {
  return levelOf(row, dbReplyLookup(row.root_post_id))
}
