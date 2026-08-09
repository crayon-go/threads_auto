/**
 * 받은 답글 수집 → 스팸 표시 → 답글 초안 생성.
 *
 * 이 기능이 왜 성장의 핵심인가
 *   앱 심사 전에는 "모르는 사람 글에 댓글" 이 API 로 불가능하다 (내가 root 소유자인 글에만
 *   답글을 달 수 있다). 그래서 지금 쓸 수 있는 유일한 대화 채널이 **내 글에 달린 답글** 이고,
 *   여기서 대화가 이어지느냐가 노출·팔로워로 직결된다.
 *
 * 설계 결정 세 가지
 * 1. **자동 숨김을 하지 않는다.** 스팸 판정은 오탐이 난다. 오탐으로 진짜 사람의 답글을
 *    숨기면 소통 기회를 영구히 잃는다. `is_spam`/`spam_score`/근거만 저장하고 숨기기는
 *    사람이 버튼으로 누른다.
 * 2. **루트 게시물에만 conversation 을 호출한다.** 문서가 "is only intended to be used on
 *    the root-level threads with replies" 라고 못 박고 있다.
 * 3. **자동 게시하지 않는다.** 답글 초안도 승인 큐를 거친다 (설정이 자동 모드면 approved).
 *    답글은 남에게 직접 말을 거는 행위라 잘못 나가면 되돌릴 수 없다.
 */
import { z } from 'zod'
import { logInfo, logWarn } from '@/lib/activity-log'
import { generateStructured, isClaudeConfigured, withRetry } from '@/lib/clients/claude'
import {
  ThreadsApiError,
  getConversation,
  manageReply,
  type HideStatus,
  type ThreadsReply,
} from '@/lib/clients/threads'
import { getDb } from '@/lib/db'
import { createDraft } from '@/lib/services/composer'
import { generateReplyText } from '@/lib/services/content-generator'
import { getPost, type PostRow } from '@/lib/services/queue'
import { getSettings } from '@/lib/settings'
import { SQL_NOW } from '@/lib/time'

export type IncomingReplyRow = {
  id: number
  threads_reply_id: string
  root_post_id: number | null
  parent_reply_id: string | null
  author_username: string | null
  text: string | null
  permalink: string | null
  timestamp: string | null
  hide_status: HideStatus | null
  is_reply_owned_by_me: number
  is_spam: number
  spam_score: number | null
  spam_reason: string | null
  hidden_at: string | null
  replied_post_id: number | null
  status: 'new' | 'drafted' | 'responded' | 'ignored'
  fetched_at: string
}

/** 답글을 훑을 기간. 오래된 글의 대화는 이미 식었고 API 호출만 늘어난다. */
const LOOKBACK_DAYS = 7

/* ── 조회 ─────────────────────────────────────────────────── */

export function getReply(id: number): IncomingReplyRow | undefined {
  return getDb().prepare('SELECT * FROM incoming_replies WHERE id = ?').get(id) as
    | IncomingReplyRow
    | undefined
}

/** 답글 화면 목록. 내가 쓴 답글은 제외한다 (대응 대상이 아니다). */
export function listIncomingReplies(limit = 100): IncomingReplyRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM incoming_replies
        WHERE is_reply_owned_by_me = 0
        ORDER BY COALESCE(timestamp, fetched_at) DESC
        LIMIT ?`,
    )
    .all(limit) as IncomingReplyRow[]
}

/**
 * 화면용 목록. 답글만 보여 주면 "무슨 글에 달린 답인지" 를 알 수 없어 사람이 판단할 수 없다.
 * 원글 본문과 우리가 만든 초안을 한 쿼리로 같이 가져온다 (행마다 다시 조회하지 않게).
 */
export type ReplyView = IncomingReplyRow & {
  root_text: string | null
  root_permalink: string | null
  draft_text: string | null
  draft_status: string | null
}

export function listRepliesForView(limit = 100): ReplyView[] {
  return getDb()
    .prepare(
      `SELECT r.*,
              root.text      AS root_text,
              root.permalink AS root_permalink,
              draft.text     AS draft_text,
              draft.status   AS draft_status
         FROM incoming_replies r
         LEFT JOIN posts root  ON root.id  = r.root_post_id
         LEFT JOIN posts draft ON draft.id = r.replied_post_id
        WHERE r.is_reply_owned_by_me = 0
        ORDER BY COALESCE(r.timestamp, r.fetched_at) DESC
        LIMIT ?`,
    )
    .all(limit) as ReplyView[]
}

export function countRepliesByStatus(): Record<IncomingReplyRow['status'], number> {
  const rows = getDb()
    .prepare(
      `SELECT status, COUNT(*) AS c FROM incoming_replies
        WHERE is_reply_owned_by_me = 0 GROUP BY status`,
    )
    .all() as { status: IncomingReplyRow['status']; c: number }[]
  const out = { new: 0, drafted: 0, responded: 0, ignored: 0 }
  for (const r of rows) out[r.status] = r.c
  return out
}

/* ── 스팸 판별 ────────────────────────────────────────────── */

const SpamVerdict = z.object({
  is_spam: z.boolean(),
  score: z.number().min(0).max(1),
  reason: z.string(),
})

/**
 * 규칙 기반 1차 판별.
 *
 * 왜 AI 앞에 규칙을 두는가: 답글 수집은 1시간마다 돌고 답글은 수십 개씩 들어온다.
 * 명백한 광고(링크 + 홍보 문구)를 매번 모델에 물으면 비용과 지연만 늘어난다.
 * 여기서 확신할 수 있는 것만 잡고, 애매한 것은 모델에게 넘긴다.
 *
 * @returns 확신하면 판정, 애매하면 null
 */
function ruleBasedSpam(text: string): { is_spam: boolean; score: number; reason: string } | null {
  const t = text.trim()
  if (t.length === 0) return { is_spam: false, score: 0, reason: '본문이 비어 있습니다.' }

  const hasLink = /(https?:\/\/|bit\.ly|t\.me|open\.kakao|카톡|톡방|dm\s*주세요|디엠)/i.test(t)
  const salesWords =
    /(무료체험|공동구매|최저가|환급|수익|부업|재택|투잡|팔로우\s*맞|맞팔|선팔|이벤트\s*당첨|후상|초대\s*코드|가입\s*시)/
  const guaranteeWords = /(100%|보장|확실히\s*빠|즉시\s*효과)/

  // 링크 + 판매 문구가 함께 있으면 사람이 봐도 스팸이다
  if (hasLink && salesWords.test(t)) {
    return { is_spam: true, score: 0.95, reason: '링크와 판매·홍보 문구가 함께 있습니다.' }
  }
  if (salesWords.test(t) && guaranteeWords.test(t)) {
    return { is_spam: true, score: 0.9, reason: '효과 보장과 판매 문구가 함께 있습니다.' }
  }
  // 아주 짧은 인사·이모지는 스팸이 아니다 (답할 가치는 별개 문제다)
  if (t.length <= 8 && !hasLink) {
    return { is_spam: false, score: 0.05, reason: '짧은 인사·반응입니다.' }
  }
  return null
}

/**
 * 답글 하나의 스팸 여부를 판정한다. 규칙으로 확신하지 못하면 모델에게 묻는다.
 * 모델 호출이 실패하면 **스팸이 아닌 쪽으로 떨어진다** — 오탐보다 미탐이 낫다.
 */
export async function scoreSpam(
  text: string,
): Promise<{ is_spam: boolean; score: number; reason: string }> {
  const quick = ruleBasedSpam(text)
  if (quick) return quick
  if (!isClaudeConfigured()) {
    return { is_spam: false, score: 0, reason: 'Claude 키가 없어 판정을 건너뜁니다.' }
  }

  try {
    const res = await withRetry(
      () =>
        generateStructured(
          [
            '아래는 내 Threads 게시물에 달린 답글이다. 스팸/광고인지 판정해라.',
            '',
            '스팸으로 볼 것: 상품·서비스 판매, 외부 링크 유도, DM 유도, 맞팔 요청,',
            '도박·투자 권유, 같은 문구를 복사해 붙인 티가 나는 답글.',
            '',
            '스팸이 **아닌** 것: 짧은 공감이나 이모지, 질문, 반대 의견, 무성의해 보이는 칭찬,',
            '오타가 많은 글, 광고처럼 들리지만 자기 경험을 말하는 글.',
            '판단이 애매하면 스팸이 아닌 쪽으로 둔다 — 사람의 답글을 잘못 숨기는 것이 더 큰 손해다.',
            '',
            '## 답글',
            text.slice(0, 800),
          ].join('\n'),
          {
            type: 'object',
            properties: {
              is_spam: { type: 'boolean', description: '스팸/광고면 true' },
              score: { type: 'number', description: '스팸 확신도 0~1' },
              reason: { type: 'string', description: '판단 근거 한 문장 (한국어)' },
            },
            required: ['is_spam', 'score', 'reason'],
          },
          SpamVerdict,
          { toolName: 'judge_spam', tier: 'fast', think: false, maxTokens: 512 },
        ),
      2,
    )
    return res
  } catch (e) {
    logWarn('replies', '스팸 판정 실패 — 스팸이 아닌 것으로 둡니다', { error: e })
    return { is_spam: false, score: 0, reason: '판정에 실패해 보류했습니다.' }
  }
}

/* ── 수집 ─────────────────────────────────────────────────── */

export type FetchResult = {
  /** conversation 을 호출한 게시물 수 */
  postsChecked: number
  /** 새로 저장한 답글 수 (내 답글 제외) */
  added: number
  /** 이미 있어서 건너뛴 수 */
  duplicates: number
  spam: number
  errors: string[]
}

/** 최근 LOOKBACK_DAYS 안에 게시된 내 루트 게시물. 답글이 달릴 수 있는 대상만 고른다. */
function recentRootPosts(limit = 30): PostRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM posts
        WHERE status='published'
          AND threads_media_id IS NOT NULL
          AND type='post'
          AND published_at >= datetime('now', ?)
        ORDER BY published_at DESC
        LIMIT ?`,
    )
    .all(`-${LOOKBACK_DAYS} days`, limit) as PostRow[]
}

/**
 * 최근 게시물의 답글을 수집한다 (잡에서 호출).
 *
 * 중복은 `threads_reply_id` UNIQUE + `ON CONFLICT DO NOTHING` 으로 막는다 — 매 주기마다
 * 같은 답글이 다시 오기 때문에 이게 없으면 테이블이 무한히 커진다.
 * 스팸 판정은 **새로 저장된 답글에만** 돌린다 (같은 답글을 매시간 다시 판정하지 않게).
 */
export async function fetchNewReplies(): Promise<FetchResult> {
  const result: FetchResult = { postsChecked: 0, added: 0, duplicates: 0, spam: 0, errors: [] }
  const posts = recentRootPosts()
  if (posts.length === 0) return result

  const db = getDb()
  const insert = db.prepare(
    `INSERT INTO incoming_replies
       (threads_reply_id, root_post_id, parent_reply_id, author_username, text,
        permalink, timestamp, hide_status, is_reply_owned_by_me, fetched_at)
     VALUES (@threads_reply_id, @root_post_id, @parent_reply_id, @author_username, @text,
             @permalink, @timestamp, @hide_status, @is_reply_owned_by_me, ${SQL_NOW})
     ON CONFLICT(threads_reply_id) DO NOTHING`,
  )
  // 숨김 상태는 threads.com 에서 사람이 직접 바꿀 수 있으므로 매번 최신값으로 덮는다
  const refresh = db.prepare(
    'UPDATE incoming_replies SET hide_status=? WHERE threads_reply_id=? AND hide_status IS NOT ?',
  )

  const fresh: { id: number; text: string }[] = []

  for (const post of posts) {
    let replies: ThreadsReply[]
    try {
      replies = await getConversation(post.threads_media_id!)
      result.postsChecked++
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // 답글이 하나도 없는 글에서 오류가 나는 경우가 있다 — 잡 전체를 멈추지 않는다
      result.errors.push(`#${post.id}: ${msg}`)
      if (e instanceof ThreadsApiError && (e.isAuthError || e.isRateLimited)) break
      continue
    }

    for (const r of replies) {
      const res = insert.run({
        threads_reply_id: r.id,
        root_post_id: post.id,
        parent_reply_id: r.replied_to?.id ?? null,
        // 비공개 계정은 username/permalink 가 null 로 온다 → 그대로 저장하고 UI 에서 표기
        author_username: r.username ?? null,
        text: r.text ?? null,
        permalink: r.permalink ?? null,
        timestamp: r.timestamp ?? null,
        hide_status: r.hide_status ?? null,
        is_reply_owned_by_me: r.is_reply_owned_by_me ? 1 : 0,
      })

      if (res.changes === 0) {
        result.duplicates++
        if (r.hide_status) refresh.run(r.hide_status, r.id, r.hide_status)
        continue
      }
      if (r.is_reply_owned_by_me) continue // 내 답글은 대응 대상이 아니다

      result.added++
      if (r.text?.trim()) fresh.push({ id: Number(res.lastInsertRowid), text: r.text })
    }
  }

  // 스팸 판정 — 새 답글에만, 순차로 (fast 모델이라 빠르지만 동시 호출로 429 를 부르지 않게)
  const update = db.prepare(
    'UPDATE incoming_replies SET is_spam=?, spam_score=?, spam_reason=? WHERE id=?',
  )
  for (const row of fresh) {
    const verdict = await scoreSpam(row.text)
    update.run(verdict.is_spam ? 1 : 0, verdict.score, verdict.reason, row.id)
    if (verdict.is_spam) result.spam++
  }

  if (result.added || result.errors.length) {
    logInfo('replies', `답글 수집: 신규 ${result.added}개 (스팸 의심 ${result.spam}개)`, {
      posts: result.postsChecked,
      duplicates: result.duplicates,
      errors: result.errors.length ? result.errors.slice(0, 3) : undefined,
    })
  }
  return result
}

/* ── 답글 초안 ────────────────────────────────────────────── */

/**
 * 같은 대화에서 이미 주고받은 말을 모은다.
 *
 * 이게 없으면 상대가 두 번째로 답했을 때 같은 되질문을 또 하게 된다 — 대화가 제자리를
 * 돌면 사람은 떠난다. `parent_reply_id` 사슬을 거슬러 올라가며 우리 답글도 섞어 시간순으로 낸다.
 */
function conversationHistory(reply: IncomingReplyRow): { from: 'me' | 'them'; text: string }[] {
  const db = getDb()
  const chain: { from: 'me' | 'them'; text: string; at: string }[] = []
  const seen = new Set<string>()

  let cursor = reply.parent_reply_id
  // 사슬이 길어도 최근 몇 턴이면 충분하다. 순환 참조 방어도 겸한다.
  for (let depth = 0; depth < 6 && cursor && !seen.has(cursor); depth++) {
    seen.add(cursor)
    const prev = db
      .prepare('SELECT * FROM incoming_replies WHERE threads_reply_id = ?')
      .get(cursor) as IncomingReplyRow | undefined
    if (prev) {
      if (prev.text) {
        chain.push({
          from: prev.is_reply_owned_by_me ? 'me' : 'them',
          text: prev.text,
          at: prev.timestamp ?? prev.fetched_at,
        })
      }
      cursor = prev.parent_reply_id
      continue
    }
    // 우리가 게시한 답글은 posts 에 있다 (incoming_replies 에 안 들어올 수 있다)
    const ours = db
      .prepare('SELECT text, published_at, created_at FROM posts WHERE threads_media_id = ?')
      .get(cursor) as { text: string; published_at: string | null; created_at: string } | undefined
    if (!ours) break
    if (ours.text) {
      chain.push({ from: 'me', text: ours.text, at: ours.published_at ?? ours.created_at })
    }
    break
  }

  return chain.sort((a, b) => a.at.localeCompare(b.at)).map(({ from, text }) => ({ from, text }))
}

export type DraftReplyResult =
  | { ok: true; postId: number; text: string; mocked: boolean }
  | { ok: false; error: string }

/**
 * 받은 답글에 달 답글 초안을 만든다.
 *
 * **대상 검증이 중요하다**: 내 게시물 트리 안의 답글에만 답할 수 있다 (심사 없이 가능한 범위).
 * `root_post_id` 가 비어 있으면 우리가 소유하지 않은 트리일 수 있으므로 막는다.
 */
export async function draftReplyFor(replyId: number): Promise<DraftReplyResult> {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, error: '답글을 찾을 수 없습니다.' }
  if (reply.is_reply_owned_by_me) return { ok: false, error: '내가 쓴 답글에는 답하지 않습니다.' }
  if (reply.status === 'responded') return { ok: false, error: '이미 답변한 답글입니다.' }
  if (!reply.text?.trim()) return { ok: false, error: '본문이 없어 답할 내용이 없습니다.' }

  // 이미 초안이 있으면 중복 생성하지 않는다 (버튼을 두 번 눌러도 안전하게)
  if (reply.replied_post_id) {
    const existing = getPost(reply.replied_post_id)
    if (existing && existing.status !== 'rejected') {
      return { ok: false, error: `이미 초안 #${existing.id} 이 있습니다.` }
    }
  }

  if (!reply.root_post_id) {
    return { ok: false, error: '내 게시물 트리에 속하지 않아 답글을 달 수 없습니다.' }
  }
  const root = getPost(reply.root_post_id)
  if (!root?.threads_media_id) {
    return { ok: false, error: '원글 정보가 없어 답글 대상을 지정할 수 없습니다.' }
  }

  const gen = await generateReplyText({
    rootText: root.text,
    replyText: reply.text,
    authorUsername: reply.author_username,
    history: conversationHistory(reply),
  })
  if (!gen.ok) return { ok: false, error: gen.error }

  // reply_to_id 에 **답글 ID** 를 넣는다 — 원글이 아니라 그 사람 답글에 붙어야 대화가 된다
  const created = createDraft({
    type: 'reply',
    text: gen.text,
    media_type: 'TEXT',
    reply_to_threads_id: reply.threads_reply_id,
    parent_post_id: root.id,
  })
  if (!created.ok) return { ok: false, error: created.error }

  getDb()
    .prepare("UPDATE incoming_replies SET status='drafted', replied_post_id=? WHERE id=?")
    .run(created.id, replyId)

  // 목업 텍스트는 사람이 반드시 고쳐야 하므로 자동 모드에서도 승인 대기로 되돌린다
  if (gen.mocked && getSettings().auto_publish) {
    getDb().prepare("UPDATE posts SET status='pending' WHERE id=?").run(created.id)
  }

  logInfo('replies', `답글 초안 #${created.id} (답글 ${replyId} 에 대한 답)`, {
    mocked: gen.mocked,
    length: [...gen.text].length,
  })
  return { ok: true, postId: created.id, text: gen.text, mocked: gen.mocked }
}

/**
 * 답할 가치가 있는 답글에 초안을 자동으로 만든다 (잡에서 호출).
 *
 * 스팸은 건너뛴다. **한 주기에 만드는 개수를 제한한다** — 답글 20개가 한꺼번에 들어오면
 * 승인 큐가 초안으로 뒤덮여 사람이 검토를 포기하게 된다.
 */
export async function draftPendingReplies(limit = 5): Promise<DraftReplyResult[]> {
  const targets = getDb()
    .prepare(
      `SELECT * FROM incoming_replies
        WHERE status='new'
          AND is_reply_owned_by_me = 0
          AND is_spam = 0
          AND text IS NOT NULL AND trim(text) <> ''
          AND root_post_id IS NOT NULL
          AND hidden_at IS NULL
        ORDER BY COALESCE(timestamp, fetched_at)
        LIMIT ?`,
    )
    .all(limit) as IncomingReplyRow[]

  const out: DraftReplyResult[] = []
  for (const t of targets) {
    const r = await draftReplyFor(t.id)
    out.push(r)
    if (!r.ok) logWarn('replies', `답글 초안 실패 (답글 ${t.id}): ${r.error}`)
  }
  return out
}

/* ── 수동 조작 ────────────────────────────────────────────── */

/** 답글 숨기기/해제. 사람이 버튼을 눌러야만 실행된다 (자동 숨김 없음). */
export async function hideReply(
  replyId: number,
  hide: boolean,
): Promise<{ ok: boolean; message: string }> {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, message: '답글을 찾을 수 없습니다.' }

  try {
    await manageReply(reply.threads_reply_id, hide)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, message: `숨기기에 실패했습니다: ${msg}` }
  }

  getDb()
    .prepare(
      hide
        ? `UPDATE incoming_replies SET hidden_at=${SQL_NOW}, hide_status='HIDDEN' WHERE id=?`
        : `UPDATE incoming_replies SET hidden_at=NULL, hide_status='UNHUSHED' WHERE id=?`,
    )
    .run(replyId)

  logInfo('replies', `답글 ${hide ? '숨김' : '숨김 해제'} (${replyId})`, {
    author: reply.author_username,
  })
  return {
    ok: true,
    message: hide
      ? '숨겼습니다. 이 답글에 달린 중첩 답글도 함께 숨겨집니다.'
      : '숨김을 해제했습니다.',
  }
}

/** 대응하지 않기로 표시. 목록에서 걸러 내는 용도. */
export function ignoreReply(replyId: number): { ok: boolean; message: string } {
  const res = getDb()
    .prepare("UPDATE incoming_replies SET status='ignored' WHERE id=? AND status <> 'responded'")
    .run(replyId)
  return res.changes === 1
    ? { ok: true, message: '무시로 표시했습니다.' }
    : { ok: false, message: '이미 답변한 답글은 무시할 수 없습니다.' }
}

/** 무시/초안 상태를 되돌린다. */
export function resetReply(replyId: number): { ok: boolean; message: string } {
  const res = getDb()
    .prepare("UPDATE incoming_replies SET status='new' WHERE id=? AND status IN ('ignored','drafted')")
    .run(replyId)
  return res.changes === 1
    ? { ok: true, message: '미확인으로 되돌렸습니다.' }
    : { ok: false, message: '되돌릴 수 없는 상태입니다.' }
}

/**
 * 스팸 표시를 사람이 뒤집는다.
 *
 * 필요한 이유: 판정이 틀렸을 때 되돌릴 방법이 없으면 그 답글은 초안 자동 생성 대상에서
 * 영구히 빠진다 (`draftPendingReplies` 가 `is_spam=0` 만 본다).
 */
export function markSpam(replyId: number, isSpam: boolean): { ok: boolean; message: string } {
  const res = getDb()
    .prepare('UPDATE incoming_replies SET is_spam=?, spam_reason=? WHERE id=?')
    .run(isSpam ? 1 : 0, isSpam ? '사람이 스팸으로 표시했습니다.' : '사람이 스팸이 아니라고 표시했습니다.', replyId)
  return res.changes === 1
    ? { ok: true, message: isSpam ? '스팸으로 표시했습니다.' : '스팸 표시를 해제했습니다.' }
    : { ok: false, message: '답글을 찾을 수 없습니다.' }
}
