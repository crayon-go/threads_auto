/**
 * 댓글 관리 화면의 묶음 — 어느 글에 달린 어떤 댓글인지, 그 밑에 무슨 말이 오갔는지.
 *
 * 규칙 (사용자가 정한 것)
 * 1. 내 글(원글·이어쓰기)에 직접 달린 댓글에는 한 번만 답글을 단다.
 * 2. 그 밑의 대댓글은 보여 주기만 한다. 답글은 달지 않는다.
 * 3. 만남·연락처·신상 질문(주의)은 답글을 달지 않고 표시만 한다.
 *
 * 하트는 다루지 않는다 — Threads API 에 누르는 기능도 눌렀는지 알려 주는 필드도 없어 사람이 Threads 에서 직접 챙긴다.
 */
import { getDb } from '@/lib/db'
import { isBlankComment } from '@/lib/comment-media'
import { cancelReplyDrafts, cancellationNote } from '@/lib/services/reply-safety'
import { levelOf, type ReplyLevel, type ReplyLookup, type ReplyNode } from '@/lib/services/reply-level'
import { getReply, resetReply, type ReplyView } from '@/lib/services/reply-monitor'
import { replyLookbackDays } from '@/lib/reply-settings'
import { SQL_NOW } from '@/lib/time'

export type CommentItem = ReplyView & {
  level: ReplyLevel
  draft_permalink: string | null
  /** 게시 대기열에서 올리지 못한 이유 */
  draft_publish_error: string | null
  /** 이어쓰기에 달린 댓글이면 그 이어쓰기 본문 */
  self_thread_text: string | null
  /** Threads 에서 직접 단 우리 답글 (앱의 초안과 연결되지 않은 것) */
  owned_answer_text: string | null
  /** 대댓글이 누구에게 단 말인지 — 'me' 는 우리 답글, 그 외는 상대 아이디 */
  reply_to: string | null
  /** 대화 단계 — 1 댓글, 2 대댓글, 3 대대댓글 … (내 답글도 한 단계로 센다) */
  depth: number
  /** 이 사람이 지금까지 내 글에 단 댓글 수 (대댓글 포함, 앱이 모은 것만). 비공개 계정이면 null */
  author_comments: number | null
  follow_ups: CommentItem[]
}

export type CommentGroup = {
  rootPostId: number | null
  rootText: string | null
  rootPermalink: string | null
  rootPublishedAt: string | null
  comments: CommentItem[]
  /** 필터와 무관한 이 글 전체의 수 — 접힌 상태에서도 남은 일을 보여 준다 */
  counts: { total: number; replyWaiting: number; drafted: number; caution: number; blank: number; declined: number; skipped: number }
  /** 아직 초안이 없는 생성 대기 댓글 — 필터와 무관하다. '이 글 답글 초안 만들기' 가 이 순서로 만든다 */
  draftTargets: number[]
  /** 이 글의 댓글을 가져온 상태 — 'never' 면 앱이 한 번도 확인하지 않았다 (댓글이 있어도 모른다) */
  syncStatus: 'never' | 'pending' | 'complete' | 'blocked'
  lastCheckedAt: string | null
  /** 기본 수집 기간 안인가. 아니면 글별 '이 글 댓글 확인' 으로 가져온다 */
  inWindow: boolean
}


/** 댓글 하나가 들어가는 칸. 칸끼리 겹치지 않아서 합이 전체 댓글 수와 맞는다. 화면의 필터도 이 칸이다. */
export type CommentBucket = 'reply' | 'drafted' | 'blank' | 'follow_up' | 'caution' | 'spam' | 'responded' | 'declined' | 'ignored' | 'skipped'
export type CommentFilter = 'all' | CommentBucket

type Row = ReplyView & { draft_permalink: string | null; draft_publish_error: string | null }
type OwnPost = { threads_media_id: string; type: string; text: string; reply_to_threads_id: string | null; asks_back?: number }

const hiddenOf = (r: Pick<Row, 'hidden_at' | 'hide_status'>) =>
  r.hidden_at !== null || Boolean(r.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(r.hide_status))

/** 글도 사진도 없는 댓글 — 스티커만 달았거나 봇일 수 있다. 사진만 있으면 일반 댓글이다. */
const blankOf = (c: Pick<Row, 'text' | 'media_type'>) => isBlankComment(c)

export function bucketOf(c: CommentItem): CommentBucket {
  // A person's explicit dismissal wins over retained remote hide metadata.
  if (c.status === 'ignored' && c.caution_cleared_at && !c.caution_reason && !c.is_spam && !c.skip_reason) return 'ignored'
  if (c.caution_reason) return 'caution'
  if (c.is_spam || hiddenOf(c)) return 'caution'
  if (c.status === 'responded') return 'responded'
  // 사람이 고른 '응답 안 함' 과 앱이 스스로 뺀 'AI 생략' 을 나눈다
  if (c.status === 'ignored') return c.skip_reason ? 'skipped' : 'ignored'
  if (blankOf(c)) return 'blank'
  if (c.level === 'follow_up') return 'follow_up'
  if (c.status === 'drafted') return 'drafted'
  if (c.status === 'new') return 'reply'
  // 답글 승인 큐에서 거절한 댓글 — 사람이 응답하지 않기로 한 것 중 따로 본다
  if (c.declined_at) return 'ignored'
  return 'ignored'
}

const matches = (c: CommentItem, filter: CommentFilter) => filter === 'all' || bucketOf(c) === filter

/**
 * 최근에 댓글이 달린 원글부터 `rootLimit` 개를 묶는다. 대댓글은 부모 사슬을 거슬러 올라가
 * 가장 가까운 '댓글' 밑에 붙인다. 사슬이 끊겨 붙일 곳이 없으면 대댓글 그대로 원글 밑에 둔다.
 */
function buildGroups(rootLimit: number): CommentGroup[] {
  const db = getDb()
  // 댓글이 모인 글 + 댓글이 없거나 아직 확인하지 않은 내 글 — 올린 글은 모두 보여야 확인했는지 알 수 있다
  const roots = db.prepare(`SELECT u.id, p.text, p.permalink, p.published_at, p.threads_media_id,
        s.status AS sync_status, s.last_checked_at,
        COALESCE(julianday(p.published_at) >= julianday('now','-${replyLookbackDays()} days'), 0) AS in_window
      FROM (
        SELECT r.root_post_id AS id, MAX(COALESCE(r.timestamp, r.fetched_at)) AS activity
          FROM incoming_replies r WHERE r.is_reply_owned_by_me=0 AND r.gone_at IS NULL GROUP BY r.root_post_id
        UNION ALL
        SELECT id, NULL FROM posts WHERE type='post' AND status='published' AND threads_media_id IS NOT NULL AND threads_media_id<>''
      ) u
      LEFT JOIN posts p ON p.id=u.id
      LEFT JOIN reply_sync_state s ON s.post_id=u.id
     GROUP BY u.id
     ORDER BY MAX(COALESCE(u.activity, p.published_at)) DESC
     LIMIT ?`).all(rootLimit) as { id: number | null; text: string | null; permalink: string | null; published_at: string | null; threads_media_id: string | null
       sync_status: CommentGroup['syncStatus'] | null; last_checked_at: string | null; in_window: number }[]
  if (!roots.length) return []

  const ids = roots.map(r => r.id).filter((id): id is number => id !== null)
  const withNull = roots.some(r => r.id === null)
  const inRoots = `(r.root_post_id IN (${ids.map(() => '?').join(',') || 'NULL'})${withNull ? ' OR r.root_post_id IS NULL' : ''})`
  const rows = db.prepare(`SELECT r.*,
        root.text AS root_text, root.permalink AS root_permalink,
        draft.text AS draft_text, draft.status AS draft_status,
        draft.content_revision AS draft_revision, draft.permalink AS draft_permalink, draft.publish_error AS draft_publish_error
      FROM incoming_replies r
      LEFT JOIN posts root  ON root.id  = r.root_post_id
      LEFT JOIN posts draft ON draft.id = r.replied_post_id
     WHERE ${inRoots} AND r.gone_at IS NULL
     ORDER BY COALESCE(r.timestamp, r.fetched_at)`).all(...ids) as Row[]
  const own = db.prepare(`SELECT threads_media_id,type,text,reply_to_threads_id,asks_back FROM posts
     WHERE status='published' AND type<>'post' AND threads_media_id IS NOT NULL`).all() as OwnPost[]
  const ownById = new Map(own.map(p => [p.threads_media_id, p]))
  // 사람마다 지금까지 내 글에 단 댓글 수 — 모든 글을 통틀어 센다 (화면에 보이는 글만이 아니라)
  const authorCounts = new Map((db.prepare(`SELECT author_username AS author, COUNT(*) AS n FROM incoming_replies
    WHERE is_reply_owned_by_me=0 AND gone_at IS NULL AND author_username IS NOT NULL GROUP BY author_username`)
    .all() as { author: string; n: number }[]).map(r => [r.author, r.n]))

  const groups: CommentGroup[] = []
  for (const root of roots) {
    const mine = rows.filter(r => r.root_post_id === root.id)
    const byId = new Map(mine.map(r => [r.threads_reply_id, r]))
    const look: ReplyLookup = {
      rootMediaId: root.threads_media_id,
      incoming: (id) => byId.get(id) as ReplyNode | undefined,
      ownPostType: (id) => ownById.get(id)?.type,
      ownReply: (id) => {
        const post = ownById.get(id)
        return post?.type === 'reply' ? { asks: post.asks_back === 1, replyTo: post.reply_to_threads_id } : undefined
      },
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
        author_comments: r.author_username ? authorCounts.get(r.author_username) ?? 1 : null,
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
      caution: all.filter(c => bucketOf(c) === 'caution').length,
      blank: all.filter(c => bucketOf(c) === 'blank').length,
      declined: all.filter(c => bucketOf(c) === 'ignored').length,
      skipped: all.filter(c => bucketOf(c) === 'skipped').length,
    }
    // 오래된 댓글부터 — 먼저 단 사람이 먼저 답을 받는다
    // 이미 초안 대기열에 있는 것은 빼 다시 요청하지 않게 한다
    const draftTargets = all.filter(c => bucketOf(c) === 'reply' && !c.draft_requested_at)
      .sort((a, b) => (a.timestamp ?? a.fetched_at).localeCompare(b.timestamp ?? b.fetched_at)).map(c => c.id)
    groups.push({ rootPostId: root.id, rootText: root.text, rootPermalink: root.permalink, rootPublishedAt: root.published_at, comments: top, counts, draftTargets,
      syncStatus: root.sync_status ?? 'never', lastCheckedAt: root.last_checked_at, inWindow: Boolean(root.in_window) })
  }
  return groups
}

export function listCommentGroups(opts: { filter?: CommentFilter; replyId?: number; rootLimit?: number } = {}): CommentGroup[] {
  const filter = opts.filter === 'spam' ? 'caution' : opts.filter === 'declined' ? 'ignored' : opts.filter ?? 'all'
  // 필터를 고르면 모든 글에서 찾는다 — 위쪽 숫자는 모든 글을 세는데 목록은 최근 20개 글만 봐서,
  // 오래된 글의 주의 댓글이 '주의 1' 인데 '조건에 맞는 댓글이 없습니다' 로 나왔다 (2026-11-18 사용자)
  const everything = filter !== 'all' || opts.replyId !== undefined
  const groups = buildGroups(opts.rootLimit ?? (everything ? -1 : 20))
  const keep = (c: CommentItem) => opts.replyId !== undefined
    ? c.id === opts.replyId || c.follow_ups.some(f => f.id === opts.replyId)
    : matches(c, filter) || c.follow_ups.some(f => matches(f, filter))
  // 필터 없이 볼 때는 댓글 0개인 글도 둔다 — 확인했는데 없는 것인지, 아직 확인하지 않은 것인지 보여야 한다
  const showEmpty = filter === 'all' && opts.replyId === undefined
  return groups
    .map(g => ({ ...g, comments: g.comments.filter(keep) }))
    .filter(g => g.comments.length > 0 || (showEmpty && g.counts.total === 0))
}

export type CommentStats = {
  replyWaiting: number; drafted: number; caution: number; responded: number
  /** 내 글을 뺀 전체 댓글 수와 칸별 내역 — 칸의 합이 total 이다 */
  total: number
  buckets: Record<CommentBucket, number>
}

/** 모든 글의 초안 대상. 필터로 줄인 화면에서도 전체를 센다. */
export function replyDraftTargets(): number[] {
  return listCommentGroups().flatMap(g => g.draftTargets)
}

export function commentStats(): CommentStats {
  const buckets: Record<CommentBucket, number> = { reply: 0, drafted: 0, blank: 0, follow_up: 0, caution: 0, spam: 0, responded: 0, declined: 0, ignored: 0, skipped: 0 }
  let total = 0
  for (const group of buildGroups(-1)) {
    for (const c of group.comments.flatMap(c => [c, ...c.follow_ups])) {
      total++
      buckets[bucketOf(c)]++
    }
  }
  return { replyWaiting: buckets.reply, drafted: buckets.drafted, caution: buckets.caution, responded: buckets.responded, total, buckets }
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
      getDb().prepare(`UPDATE incoming_replies SET caution_reason='사람이 주의로 표시했습니다.', caution_cleared_at=NULL,
        status=CASE WHEN status='responded' THEN status ELSE 'ignored' END WHERE id=?`).run(replyId)
      const note = cancellationNote(cancelReplyDrafts(reply.threads_reply_id, '주의 댓글의 예약 답글을 취소했습니다.'))
      return { ok: true, message: `주의로 표시했습니다. 답글 대상에서 뺐습니다.${note}` }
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
  mediaType: string | null
  mediaUrl: string | null
  permalink: string | null
}

export function replyQueueContext(posts: { id: number; reply_to_threads_id: string | null }[]): Map<number, ReplyQueueContext> {
  const find = getDb().prepare(`SELECT i.id AS replyId, i.author_username AS author, i.text, i.root_post_id AS rootPostId,
    r.text AS rootText, i.caution_reason AS cautionReason, i.gone_at AS goneAt,
    i.media_type AS mediaType, i.media_url AS mediaUrl, COALESCE(i.permalink, r.permalink) AS permalink
    FROM incoming_replies i LEFT JOIN posts r ON r.id=i.root_post_id WHERE i.threads_reply_id=?`)
  const out = new Map<number, ReplyQueueContext>()
  for (const p of posts) {
    const row = p.reply_to_threads_id ? find.get(p.reply_to_threads_id) as ReplyQueueContext | undefined : undefined
    if (row) out.set(p.id, row)
  }
  return out
}
