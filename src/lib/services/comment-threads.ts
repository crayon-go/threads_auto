/**
 * 댓글 관리 화면의 묶음 — 어느 글에 달린 어떤 댓글인지, 그 밑에 무슨 말이 오갔는지.
 *
 * 규칙 (사용자가 정한 것)
 * 1. 내 글(원글·이어쓰기)에 직접 달린 댓글에는 한 번만 답글을 단다.
 * 2. 그 밑의 대댓글은 보여 주고 하트만 누른다. 답글은 달지 않는다.
 * 3. 만남·연락처·신상 질문(주의)은 하트도 답글도 하지 않고 표시만 한다.
 *
 * 하트는 Threads API 에 엔드포인트가 없다 (조회·숨기기·답글만 있다). 사람이 Threads 에서
 * 누르고 여기에는 눌렀다는 기록만 남긴다 — 무엇이 남았는지 놓치지 않게 하는 것이 목적이다.
 */
import { getDb } from '@/lib/db'
import { cancelReplyDrafts, cancellationNote } from '@/lib/services/reply-safety'
import { levelOf, type ReplyLevel, type ReplyLookup, type ReplyNode } from '@/lib/services/reply-level'
import { getReply, resetReply, type ReplyView } from '@/lib/services/reply-monitor'
import { SQL_NOW } from '@/lib/time'

export type CommentItem = ReplyView & {
  level: ReplyLevel
  draft_permalink: string | null
  /** 이어쓰기에 달린 댓글이면 그 이어쓰기 본문 */
  self_thread_text: string | null
  /** Threads 에서 직접 단 우리 답글 (앱의 초안과 연결되지 않은 것) */
  owned_answer_text: string | null
  /** 대댓글이 누구에게 단 말인지 — 'me' 는 우리 답글, 그 외는 상대 아이디 */
  reply_to: string | null
  /** 대화 단계 — 1 댓글, 2 대댓글, 3 대대댓글 … (내 답글도 한 단계로 센다) */
  depth: number
  follow_ups: CommentItem[]
}

export type CommentGroup = {
  rootPostId: number | null
  rootText: string | null
  rootPermalink: string | null
  rootPublishedAt: string | null
  comments: CommentItem[]
  /** 필터와 무관한 이 글 전체의 수 — 접힌 상태에서도 남은 일을 보여 준다 */
  counts: { total: number; replyWaiting: number; drafted: number; likeWaiting: number; caution: number; blank: number; declined: number }
  /** 아직 초안이 없는 답글 대기 댓글 — 필터와 무관하다. '이 글 답글 초안 만들기' 가 이 순서로 만든다 */
  draftTargets: number[]
}

export type CommentFilter = 'all' | 'reply' | 'like' | 'caution' | 'blank' | 'declined'

/**
 * 댓글 하나가 들어가는 칸. 칸끼리 겹치지 않아서 합이 전체 댓글 수와 맞는다.
 * 하트 대기는 다른 축이라 여기에 넣지 않는다 (답글 대기이면서 하트 대기일 수 있다).
 */
export type CommentBucket = 'reply' | 'drafted' | 'blank' | 'follow_up' | 'caution' | 'spam' | 'responded' | 'declined' | 'ignored'

type Row = ReplyView & { draft_permalink: string | null }
type OwnPost = { threads_media_id: string; type: string; text: string; reply_to_threads_id: string | null }

const hiddenOf = (r: Pick<Row, 'hidden_at' | 'hide_status'>) =>
  r.hidden_at !== null || Boolean(r.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(r.hide_status))

/** 본문이 없는 댓글 — API 가 text 를 주지 않는다. 사진·스티커만 단 댓글이거나 봇일 수 있다. */
const blankOf = (c: Pick<Row, 'text'>) => !c.text?.trim()

/**
 * 하트를 눌러야 하는 댓글. 우리 글·주의·스팸·숨김·본문 없음은 제외한다.
 * 본문 없는 댓글은 대부분 이름+숫자 계정이 몇 초 사이에 몰아 단 봇이다 — 하트를 누르면 봇에 반응하는 계정이 된다.
 */
export function likeEligible(r: Pick<Row, 'is_reply_owned_by_me' | 'caution_reason' | 'is_spam' | 'hidden_at' | 'hide_status' | 'text'>): boolean {
  return !r.is_reply_owned_by_me && !r.caution_reason && !r.is_spam && !hiddenOf(r) && !blankOf(r)
}

/**
 * 아직 우리 답글이 필요한 댓글 (초안이 있어도 게시 전이면 포함). 본문이 없는 댓글(API 가 text 를
 * 주지 않는 것)은 초안을 만들 수 없으니 세지 않는다.
 */
function needsReply(c: CommentItem): boolean {
  return c.level === 'comment' && !blankOf(c) && !c.caution_reason && !c.is_spam && !hiddenOf(c) &&
    (c.status === 'new' || c.status === 'drafted')
}

export function bucketOf(c: CommentItem): CommentBucket {
  if (c.caution_reason) return 'caution'
  if (c.is_spam || hiddenOf(c)) return 'spam'
  if (c.status === 'responded') return 'responded'
  if (blankOf(c)) return 'blank'
  if (c.level === 'follow_up') return 'follow_up'
  if (c.status === 'drafted') return 'drafted'
  if (c.status === 'new') return 'reply'
  // 답글 승인 큐에서 거절한 댓글 — 사람이 응답하지 않기로 한 것 중 따로 본다
  if (c.declined_at) return 'declined'
  return 'ignored'
}

function matches(c: CommentItem, filter: CommentFilter): boolean {
  if (filter === 'reply') return needsReply(c)
  if (filter === 'like') return likeEligible(c) && !c.liked_at
  if (filter === 'caution') return Boolean(c.caution_reason)
  if (filter === 'blank') return bucketOf(c) === 'blank'
  if (filter === 'declined') return bucketOf(c) === 'declined'
  return true
}

/**
 * 최근에 댓글이 달린 원글부터 `rootLimit` 개를 묶는다. 대댓글은 부모 사슬을 거슬러 올라가
 * 가장 가까운 '댓글' 밑에 붙인다. 사슬이 끊겨 붙일 곳이 없으면 대댓글 그대로 원글 밑에 둔다.
 */
function buildGroups(rootLimit: number): CommentGroup[] {
  const db = getDb()
  const roots = db.prepare(`SELECT r.root_post_id AS id, p.text, p.permalink, p.published_at, p.threads_media_id
      FROM incoming_replies r LEFT JOIN posts p ON p.id=r.root_post_id
     WHERE r.is_reply_owned_by_me=0 AND r.gone_at IS NULL
     GROUP BY r.root_post_id
     ORDER BY MAX(COALESCE(r.timestamp, r.fetched_at)) DESC
     LIMIT ?`).all(rootLimit) as { id: number | null; text: string | null; permalink: string | null; published_at: string | null; threads_media_id: string | null }[]
  if (!roots.length) return []

  const ids = roots.map(r => r.id).filter((id): id is number => id !== null)
  const withNull = roots.some(r => r.id === null)
  const inRoots = `(r.root_post_id IN (${ids.map(() => '?').join(',') || 'NULL'})${withNull ? ' OR r.root_post_id IS NULL' : ''})`
  const rows = db.prepare(`SELECT r.*,
        root.text AS root_text, root.permalink AS root_permalink,
        draft.text AS draft_text, draft.status AS draft_status,
        draft.content_revision AS draft_revision, draft.permalink AS draft_permalink
      FROM incoming_replies r
      LEFT JOIN posts root  ON root.id  = r.root_post_id
      LEFT JOIN posts draft ON draft.id = r.replied_post_id
     WHERE ${inRoots} AND r.gone_at IS NULL
     ORDER BY COALESCE(r.timestamp, r.fetched_at)`).all(...ids) as Row[]
  const own = db.prepare(`SELECT threads_media_id,type,text,reply_to_threads_id FROM posts
     WHERE status='published' AND type<>'post' AND threads_media_id IS NOT NULL`).all() as OwnPost[]
  const ownById = new Map(own.map(p => [p.threads_media_id, p]))

  const groups: CommentGroup[] = []
  for (const root of roots) {
    const mine = rows.filter(r => r.root_post_id === root.id)
    const byId = new Map(mine.map(r => [r.threads_reply_id, r]))
    const look: ReplyLookup = {
      rootMediaId: root.threads_media_id,
      incoming: (id) => byId.get(id) as ReplyNode | undefined,
      ownPostType: (id) => ownById.get(id)?.type,
    }
    const items = new Map<string, CommentItem>()
    for (const r of mine) {
      if (r.is_reply_owned_by_me) continue
      const parent = r.parent_reply_id
      const level = levelOf(r, look)
      const parentText = parent && level === 'comment' && parent !== root.threads_media_id
        ? (ownById.get(parent)?.text ?? byId.get(parent)?.text ?? null) : null
      const answered = mine.find(o => o.is_reply_owned_by_me && o.parent_reply_id === r.threads_reply_id)
      const parentRow = parent ? byId.get(parent) : undefined
      items.set(r.threads_reply_id, {
        ...r,
        level,
        self_thread_text: parentText,
        owned_answer_text: r.draft_status === 'published' ? null : (answered?.text ?? null),
        depth: level === 'comment' ? 1 : 2,
        reply_to: level === 'comment' || !parent ? null
          : ownById.has(parent) || parentRow?.is_reply_owned_by_me ? 'me'
            : parentRow?.author_username ?? '비공개 사용자',
        follow_ups: [],
      })
    }

    const top: CommentItem[] = []
    for (const item of items.values()) {
      if (item.level === 'comment') { top.push(item); continue }
      // 가장 가까운 '댓글' 을 찾는다. 우리 답글(posts)과 내 행(incoming)을 모두 거친다.
      let cursor = item.parent_reply_id
      let anchor: CommentItem | undefined
      let hops = 1
      for (; cursor && hops <= 50; hops++) {
        const hit = items.get(cursor)
        if (hit?.level === 'comment') { anchor = hit; break }
        cursor = byId.get(cursor)?.parent_reply_id ?? ownById.get(cursor)?.reply_to_threads_id ?? null
        if (cursor === root.threads_media_id) break
      }
      if (anchor) { item.depth = 1 + hops; anchor.follow_ups.push(item) }
      else top.push(item)
    }
    // 최근 댓글이 위로. 대댓글은 대화 순서(오래된 것부터)대로 둔다.
    top.sort((a, b) => (b.timestamp ?? b.fetched_at).localeCompare(a.timestamp ?? a.fetched_at))
    const all = [...items.values()]
    const counts = {
      total: all.length,
      replyWaiting: all.filter(c => bucketOf(c) === 'reply').length,
      drafted: all.filter(c => bucketOf(c) === 'drafted').length,
      likeWaiting: all.filter(c => likeEligible(c) && !c.liked_at).length,
      caution: all.filter(c => c.caution_reason).length,
      blank: all.filter(c => bucketOf(c) === 'blank').length,
      declined: all.filter(c => bucketOf(c) === 'declined').length,
    }
    // 오래된 댓글부터 — 먼저 단 사람이 먼저 답을 받는다
    const draftTargets = all.filter(c => bucketOf(c) === 'reply')
      .sort((a, b) => (a.timestamp ?? a.fetched_at).localeCompare(b.timestamp ?? b.fetched_at)).map(c => c.id)
    groups.push({ rootPostId: root.id, rootText: root.text, rootPermalink: root.permalink, rootPublishedAt: root.published_at, comments: top, counts, draftTargets })
  }
  return groups
}

export function listCommentGroups(opts: { filter?: CommentFilter; replyId?: number; rootLimit?: number } = {}): CommentGroup[] {
  const filter = opts.filter ?? 'all'
  const groups = buildGroups(opts.rootLimit ?? 20)
  const keep = (c: CommentItem) => opts.replyId !== undefined
    ? c.id === opts.replyId || c.follow_ups.some(f => f.id === opts.replyId)
    : matches(c, filter) || c.follow_ups.some(f => matches(f, filter))
  return groups
    .map(g => ({ ...g, comments: g.comments.filter(keep) }))
    .filter(g => g.comments.length > 0)
}

export type CommentStats = {
  replyWaiting: number; drafted: number; likeWaiting: number; caution: number; responded: number
  /** 내 글을 뺀 전체 댓글 수와 칸별 내역 — 칸의 합이 total 이다 */
  total: number
  buckets: Record<CommentBucket, number>
}

/** 모든 글의 초안 대상. 필터로 줄인 화면에서도 전체를 센다. */
export function replyDraftTargets(): number[] {
  return listCommentGroups().flatMap(g => g.draftTargets)
}

export function commentStats(): CommentStats {
  const buckets: Record<CommentBucket, number> = { reply: 0, drafted: 0, blank: 0, follow_up: 0, caution: 0, spam: 0, responded: 0, declined: 0, ignored: 0 }
  let total = 0
  let likeWaiting = 0
  for (const group of buildGroups(-1)) {
    for (const c of group.comments.flatMap(c => [c, ...c.follow_ups])) {
      total++
      buckets[bucketOf(c)]++
      if (likeEligible(c) && !c.liked_at) likeWaiting++
    }
  }
  return { replyWaiting: buckets.reply, drafted: buckets.drafted, likeWaiting, caution: buckets.caution, responded: buckets.responded, total, buckets }
}

/** Threads 에서 하트를 눌렀다는 기록. 실제 하트는 Threads 화면에서 사람이 누른다. */
export function setLiked(replyId: number, liked: boolean): { ok: boolean; message: string } {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, message: '댓글을 찾을 수 없습니다.' }
  if (liked && !likeEligible(reply)) {
    return {
      ok: false,
      message: reply.caution_reason ? '주의 댓글에는 하트를 누르지 않습니다.'
        : blankOf(reply) ? '본문 없는 댓글(봇 의심)에는 하트를 누르지 않습니다.'
          : '내 글, 스팸, 숨긴 댓글에는 하트를 표시하지 않습니다.',
    }
  }
  getDb().prepare(`UPDATE incoming_replies SET liked_at=${liked ? SQL_NOW : 'NULL'} WHERE id=?`).run(replyId)
  return { ok: true, message: liked ? '하트 누름으로 기록했습니다.' : '하트 기록을 지웠습니다.' }
}

/**
 * 주의(만남·연락처·신상 질문) 표시를 사람이 고친다.
 *
 * 해제하면 무시 상태도 미확인으로 되돌려 다음 확인 때 초안을 만든다. 숨김·스팸은 그대로 둔다.
 */
export function markCaution(replyId: number, caution: boolean): { ok: boolean; message: string } {
  const reply = getReply(replyId)
  if (!reply || reply.is_reply_owned_by_me) return { ok: false, message: '댓글을 찾을 수 없습니다.' }
  if (caution) {
    return getDb().transaction(() => {
      getDb().prepare(`UPDATE incoming_replies SET caution_reason='사람이 주의로 표시했습니다.', caution_cleared_at=NULL, liked_at=NULL,
        status=CASE WHEN status='responded' THEN status ELSE 'ignored' END WHERE id=?`).run(replyId)
      const note = cancellationNote(cancelReplyDrafts(reply.threads_reply_id, '주의 댓글의 예약 답글을 취소했습니다.'))
      return { ok: true, message: `주의로 표시했습니다. 하트와 답글 대상에서 뺐습니다.${note}` }
    }).immediate()
  }
  if (!reply.caution_reason) return { ok: false, message: '주의 표시가 없는 댓글입니다.' }
  getDb().prepare(`UPDATE incoming_replies SET caution_reason=NULL, caution_cleared_at=${SQL_NOW} WHERE id=?`).run(replyId)
  if (reply.status !== 'ignored' || reply.is_spam || hiddenOf(reply)) return { ok: true, message: '주의 표시를 해제했습니다.' }
  const reset = resetReply(replyId)
  return { ok: true, message: reset.ok ? '주의 표시를 해제하고 미확인으로 되돌렸습니다.' : `주의 표시를 해제했습니다. ${reset.message}` }
}

/** 답글 승인 큐에서 함께 보여 줄 것 — 누구의 무슨 댓글에, 어느 내 글 밑에서 다는 답글인지. */
export type ReplyQueueContext = {
  replyId: number
  author: string | null
  text: string | null
  rootPostId: number | null
  rootText: string | null
  cautionReason: string | null
  goneAt: string | null
}

export function replyQueueContext(posts: { id: number; reply_to_threads_id: string | null }[]): Map<number, ReplyQueueContext> {
  const find = getDb().prepare(`SELECT i.id AS replyId, i.author_username AS author, i.text, i.root_post_id AS rootPostId,
    r.text AS rootText, i.caution_reason AS cautionReason, i.gone_at AS goneAt
    FROM incoming_replies i LEFT JOIN posts r ON r.id=i.root_post_id WHERE i.threads_reply_id=?`)
  const out = new Map<number, ReplyQueueContext>()
  for (const p of posts) {
    const row = p.reply_to_threads_id ? find.get(p.reply_to_threads_id) as ReplyQueueContext | undefined : undefined
    if (row) out.set(p.id, row)
  }
  return out
}
