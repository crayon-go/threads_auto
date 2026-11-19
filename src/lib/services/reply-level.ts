/**
 * 댓글의 단계 — 답글을 달 댓글인가, 보여 주기만 할 대댓글인가.
 *
 * 내 글(원글·이어쓰기)에 직접 달린 것만 '댓글' 이고 한 번 답글을 단다. 우리 답글이나 다른
 * 사람 댓글 밑에 달린 것은 '대댓글' 이다 — 보여 주기만 하고 답하지 않는다. 대화를 끝없이 이어 가면
 * 답글이 사람 대신 대화하는 티가 나고, 한 사람에게 계속 매달리는 계정처럼 보인다.
 *
 * 예외 하나 (2026-11-19 사용자): 내가 댓글에 **되묻는 답글**을 달았고 같은 사람이 거기에 답했으면 'answer' 다 —
 * 물어 놓고 답을 무시하지 않게 한 번만 더 답한다. 그 답글에 또 달린 것은 다시 대댓글이라 왕복은 두 번에서 끝난다.
 *
 * 이어쓰기는 posts 에 self_thread 로 있거나(앱에서 게시), Threads 에서 직접 이어 쓴 경우
 * 원글(또는 다른 이어쓰기)에 달린 내 답글로만 보인다. 둘 다 이어쓰기로 본다.
 */
import { getDb } from '@/lib/db'

export type ReplyLevel = 'comment' | 'follow_up' | 'answer'

/** 답글을 달 수 있는 단계인지 */
export const answerable = (level: ReplyLevel) => level === 'comment' || level === 'answer'

export type ReplyNode = { threads_reply_id: string; parent_reply_id: string | null; is_reply_owned_by_me: number; author_username?: string | null }

export type ReplyLookup = {
  rootMediaId: string | null
  incoming: (id: string) => ReplyNode | undefined
  /** 게시 완료된 우리 게시물의 type (post/reply/self_thread) */
  ownPostType: (id: string) => string | undefined
  /** 게시 완료된 우리 답글 — 되물음으로 끝냈는지와 어느 댓글에 단 것인지. 없으면 'answer' 를 판정하지 않는다 */
  ownReply?: (id: string) => { asks: boolean; replyTo: string | null } | undefined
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
export function levelOf(row: Pick<ReplyNode, 'parent_reply_id' | 'author_username'>, look: ReplyLookup): ReplyLevel {
  const parent = row.parent_reply_id
  if (!parent || parent === look.rootMediaId) return 'comment'
  if (isSelfThreadNode(parent, look)) return 'comment'
  // 내가 되물은 답글에, 그 댓글을 쓴 사람이 답했을 때만
  const mine = look.ownReply?.(parent)
  if (mine?.asks && mine.replyTo) {
    const asked = look.incoming(mine.replyTo)
    if (asked && !asked.is_reply_owned_by_me && row.author_username && asked.author_username === row.author_username &&
        directComment(asked, look)) return 'answer'
  }
  return 'follow_up'
}

/** 내 글(원글·이어쓰기)에 직접 달린 댓글인지 — 'answer' 판정이 자기 자신을 다시 부르지 않게 따로 둔다 */
function directComment(row: Pick<ReplyNode, 'parent_reply_id'>, look: ReplyLookup): boolean {
  const parent = row.parent_reply_id
  return !parent || parent === look.rootMediaId || isSelfThreadNode(parent, look)
}

export function dbReplyLookup(rootPostId: number | null): ReplyLookup {
  const db = getDb()
  const root = rootPostId
    ? db.prepare('SELECT threads_media_id FROM posts WHERE id=?').get(rootPostId) as { threads_media_id: string | null } | undefined
    : undefined
  const incoming = db.prepare(`SELECT threads_reply_id,parent_reply_id,is_reply_owned_by_me,author_username FROM incoming_replies
    WHERE threads_reply_id=? AND root_post_id IS ?`)
  const own = db.prepare("SELECT type, asks_back, reply_to_threads_id FROM posts WHERE threads_media_id=? AND status='published' LIMIT 1")
  type Own = { type: string; asks_back: number; reply_to_threads_id: string | null }
  return {
    rootMediaId: root?.threads_media_id ?? null,
    incoming: (id) => incoming.get(id, rootPostId) as ReplyNode | undefined,
    ownPostType: (id) => (own.get(id) as Own | undefined)?.type,
    ownReply: (id) => {
      const row = own.get(id) as Own | undefined
      return row?.type === 'reply' ? { asks: row.asks_back === 1, replyTo: row.reply_to_threads_id } : undefined
    },
  }
}

export function replyLevel(row: Pick<ReplyNode, 'parent_reply_id' | 'author_username'> & { root_post_id: number | null }): ReplyLevel {
  return levelOf(row, dbReplyLookup(row.root_post_id))
}
