/**
 * 키워드로 남의 게시물을 발굴해 댓글 초안을 만든다.
 *
 * **이 기능은 앱 심사를 통과해야 실제로 동작한다.**
 * 문서: "If your app has not been approved for the `threads_keyword_search` permission,
 * the search will be performed only on posts owned by the authenticated user."
 * 즉 미승인 상태에서는 **오류가 아니라 조용히 내 글만** 돌아온다. 그래서 승인 여부를
 * 코드로 확인할 방법이 응답을 들여다보는 것밖에 없다 → `detectApproval()` 이 그 일을 한다.
 *
 * 미승인이어도 검색 호출 자체는 성공한다는 점이 중요하다. App Review 제출 요건이
 * "각 권한으로 최소 1회 성공 호출" 이므로, 승인 감지 시도가 그 요건을 동시에 채운다.
 */
import { z } from 'zod'
import { logInfo, logWarn } from '@/lib/activity-log'
import { generateStructured, isClaudeConfigured, withRetry } from '@/lib/clients/claude'
import { ThreadsApiError, keywordSearch, type KeywordHit } from '@/lib/clients/threads'
import { getDb } from '@/lib/db'
import { isMockMode } from '@/lib/env'
import { createDraft } from '@/lib/services/composer'
import { generateOutboundComment } from '@/lib/services/content-generator'
import { getSettings, setSettings } from '@/lib/settings'
import { SQL_NOW } from '@/lib/time'

export type KeywordCandidateRow = {
  id: number
  keyword: string
  threads_media_id: string
  author_username: string | null
  text: string | null
  permalink: string | null
  score: number | null
  ai_comment: string | null
  draft_post_id: number | null
  status: 'found' | 'drafted' | 'responded' | 'skipped'
  found_at: string
}

/** 이 점수 미만이면 초안을 만들지 않는다. 아무 글에나 댓글을 달면 계정 인상이 나빠진다. */
const MIN_SCORE = 0.6

/** 한 주기에 훑을 키워드 수. 쿼터(2,200/일)는 넉넉하지만 AI 비용이 선형으로 늘어난다. */
const KEYWORDS_PER_RUN = 3

/* ── 조회 ─────────────────────────────────────────────────── */

export function listCandidates(limit = 100): KeywordCandidateRow[] {
  return getDb()
    .prepare('SELECT * FROM keyword_candidates ORDER BY id DESC LIMIT ?')
    .all(limit) as KeywordCandidateRow[]
}

/** 화면용 목록 — 우리가 만든 댓글 초안을 같이 보여 줘야 사람이 승인 여부를 판단할 수 있다. */
export type CandidateView = KeywordCandidateRow & {
  draft_text: string | null
  draft_status: string | null
}

export function listCandidatesForView(limit = 100): CandidateView[] {
  return getDb()
    .prepare(
      `SELECT c.*, d.text AS draft_text, d.status AS draft_status
         FROM keyword_candidates c
         LEFT JOIN posts d ON d.id = c.draft_post_id
        ORDER BY c.id DESC
        LIMIT ?`,
    )
    .all(limit) as CandidateView[]
}

export function getCandidate(id: number): KeywordCandidateRow | undefined {
  return getDb().prepare('SELECT * FROM keyword_candidates WHERE id = ?').get(id) as
    | KeywordCandidateRow
    | undefined
}

/* ── 승인 감지 ────────────────────────────────────────────── */

export type ApprovalCheck = {
  approved: boolean
  /** 사람에게 보여 줄 판정 근거 */
  reason: string
  /** 검색이 아예 실패한 경우 (권한 오류 등) */
  error?: string
  hits: KeywordHit[]
}

/**
 * 키워드 검색 1회로 심사 승인 여부를 판정한다.
 *
 * 판정 규칙: 결과에 **내 계정이 아닌 작성자가 하나라도 있으면 승인**이다.
 * 결과가 0건이면 판정할 수 없다 — 승인됐지만 그 키워드로 최근 글이 없을 수도 있고,
 * 미승인이라 내 글만 찾다가 못 찾았을 수도 있다. 이때는 상태를 **바꾸지 않는다**
 * (섣불리 false 로 덮으면 이미 승인된 계정의 기능을 끄게 된다).
 */
export async function detectApproval(keyword?: string): Promise<ApprovalCheck> {
  const settings = getSettings()
  const probe = keyword ?? settings.keywords[0] ?? '홈트'
  const me = settings.threads_username.toLowerCase()

  let hits: KeywordHit[]
  try {
    hits = await keywordSearch(probe, { searchType: 'RECENT', limit: 25 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // 계정 차단(code 200)은 isPermissionError 범위와 겹치지만 심사와 무관하다.
    // 여기서 걸러내지 않으면 차단된 동안 이미 승인된 계정의 keyword_search_approved 를
    // false 로 덮어써서, 차단이 풀린 뒤에도 발굴 기능이 꺼진 채로 남는다.
    if (e instanceof ThreadsApiError && e.isAccessBlocked) {
      return { approved: settings.keyword_search_approved, reason: 'Meta 가 API 접근을 차단해 판정할 수 없습니다.', error: msg, hits: [] }
    }
    // 권한 오류는 "심사 필요" 의 또 다른 얼굴이다 — 실패로 기록하되 승인 플래그는 내린다
    if (e instanceof ThreadsApiError && e.isPermissionError) {
      if (settings.keyword_search_approved) {
        setSettings({ keyword_search_approved: false })
        logWarn('discover', '키워드 검색 권한이 거부됐습니다. 기능을 다시 비활성화합니다.', {
          error: msg,
        })
      }
      return { approved: false, reason: '키워드 검색 권한이 없습니다 (앱 심사 필요).', error: msg, hits: [] }
    }
    return { approved: false, reason: '키워드 검색에 실패했습니다.', error: msg, hits: [] }
  }

  if (hits.length === 0) {
    return {
      approved: settings.keyword_search_approved,
      reason: `'${probe}' 검색 결과가 0건이라 승인 여부를 판정할 수 없습니다.`,
      hits,
    }
  }

  // 모의 모드에서는 가짜 데이터가 남의 글이므로 승인으로 오판할 수 있다 → 플래그를 건드리지 않는다
  if (isMockMode()) {
    return { approved: settings.keyword_search_approved, reason: '모의 모드에서는 판정하지 않습니다.', hits }
  }

  const others = hits.filter((h) => h.username && h.username.toLowerCase() !== me)
  const approved = others.length > 0

  if (approved !== settings.keyword_search_approved) {
    setSettings({ keyword_search_approved: approved })
    if (approved) {
      logInfo('discover', '키워드 검색이 승인된 것으로 확인됐습니다. 발굴 기능을 켭니다.', {
        keyword: probe,
        others: others.length,
      })
    } else {
      logWarn('discover', '키워드 검색 결과가 내 글뿐입니다. 앱 심사가 필요합니다.', { keyword: probe })
    }
  }

  return {
    approved,
    reason: approved
      ? `타인 게시물 ${others.length}건이 반환됐습니다 — 승인된 상태입니다.`
      : `결과 ${hits.length}건이 모두 내 게시물입니다 — 앱 심사가 필요합니다.`,
    hits,
  }
}

/* ── 소통 가치 평가 ───────────────────────────────────────── */

const ValueVerdict = z.object({
  score: z.number().min(0).max(1),
  reason: z.string(),
})

/**
 * 이 글에 댓글을 달 가치가 있는지 점수를 낸다.
 *
 * 필요한 이유: 검색 결과에는 광고·판매글이 섞여 있고, 그런 글에 댓글을 달면 내 계정이
 * 같은 부류로 보인다. 초안 생성(비싼 호출)에 들어가기 전에 여기서 걸러야 한다.
 */
async function scoreCandidate(hit: KeywordHit): Promise<{ score: number; reason: string }> {
  const text = (hit.text ?? '').trim()
  if (!text) return { score: 0, reason: '본문이 없어 댓글을 쓸 수 없습니다.' }
  if (hit.is_reply) return { score: 0.2, reason: '답글이라 대화 맥락을 알 수 없습니다.' }
  if (!isClaudeConfigured()) {
    return { score: 0, reason: 'Claude 키가 없어 평가를 건너뜁니다.' }
  }

  try {
    return await withRetry(
      () =>
        generateStructured(
          [
            '아래는 Threads 에서 찾은 남의 게시물이다. 내가 댓글을 달아 대화를 시작할 가치가',
            '있는지 0~1 로 평가해라. 나는 운동·다이어트·일상 기록을 쓰는 개인 계정이다.',
            '',
            '높은 점수: 개인적인 경험이나 고민을 쓴 글, 질문으로 끝난 글, 내가 겪어 본 주제.',
            '낮은 점수: 광고·판매·공동구매, 정치·논쟁, 뉴스 인용, 유명인 글, 맥락 없는 한 줄,',
            '이미 댓글이 아주 많아 내 말이 묻힐 글, 내가 경험으로 보탤 말이 없는 주제.',
            '',
            '## 게시물',
            text.slice(0, 800),
          ].join('\n'),
          {
            type: 'object',
            properties: {
              score: { type: 'number', description: '소통 가치 0~1' },
              reason: { type: 'string', description: '판단 근거 한 문장 (한국어)' },
            },
            required: ['score', 'reason'],
          },
          ValueVerdict,
          { toolName: 'score_candidate', tier: 'fast', think: false, maxTokens: 512 },
        ),
      2,
    )
  } catch (e) {
    logWarn('discover', '후보 평가 실패', { error: e })
    return { score: 0, reason: '평가에 실패했습니다.' }
  }
}

/* ── 수집 ─────────────────────────────────────────────────── */

export type ScoutResult = {
  /** 미승인이라 건너뛴 경우 */
  skipped: boolean
  reason: string
  keywordsChecked: number
  added: number
  duplicates: number
  drafted: number
}

/**
 * 키워드로 후보를 발굴하고 가치 있는 것에 댓글 초안을 만든다 (잡에서 호출).
 *
 * 승인 감지를 **매번 먼저 돌린다** — 심사가 통과되는 시점을 우리가 알 수 없으므로,
 * 검색 1회를 승인 확인 겸 첫 키워드 조회로 쓴다. 미승인이면 여기서 끝난다.
 */
export async function scoutKeywords(): Promise<ScoutResult> {
  const out: ScoutResult = {
    skipped: false,
    reason: '',
    keywordsChecked: 0,
    added: 0,
    duplicates: 0,
    drafted: 0,
  }

  const settings = getSettings()
  if (settings.keywords.length === 0) {
    out.skipped = true
    out.reason = '설정에 키워드가 없습니다.'
    return out
  }

  const check = await detectApproval(settings.keywords[0])
  if (!check.approved) {
    out.skipped = true
    out.reason = check.reason
    return out
  }

  const db = getDb()
  const insert = db.prepare(
    `INSERT INTO keyword_candidates
       (keyword, threads_media_id, author_username, text, permalink, found_at)
     VALUES (?, ?, ?, ?, ?, ${SQL_NOW})
     ON CONFLICT(threads_media_id) DO NOTHING`,
  )
  const me = settings.threads_username.toLowerCase()
  const fresh: { id: number; hit: KeywordHit }[] = []

  // 첫 키워드는 승인 감지에서 이미 검색했으므로 그 결과를 재사용한다 (쿼터 절약)
  const keywords = settings.keywords.slice(0, KEYWORDS_PER_RUN)
  for (const [i, keyword] of keywords.entries()) {
    let hits: KeywordHit[]
    if (i === 0) {
      hits = check.hits
    } else {
      try {
        hits = await keywordSearch(keyword, { searchType: 'RECENT', limit: 25 })
      } catch (e) {
        logWarn('discover', `'${keyword}' 검색 실패`, { error: e })
        continue
      }
    }
    out.keywordsChecked++

    for (const hit of hits) {
      // 내 글은 후보가 아니다 (미승인 상태에서 섞여 들어오는 경로도 여기서 막힌다)
      if (!hit.username || hit.username.toLowerCase() === me) continue
      const res = insert.run(
        keyword,
        hit.id,
        hit.username,
        hit.text ?? null,
        hit.permalink ?? null,
      )
      if (res.changes === 0) {
        out.duplicates++
        continue
      }
      out.added++
      fresh.push({ id: Number(res.lastInsertRowid), hit })
    }
  }

  // 평가 → 가치 있는 것만 초안. 순차 실행으로 429 를 피한다.
  const update = db.prepare('UPDATE keyword_candidates SET score=?, ai_comment=? WHERE id=?')
  for (const { id, hit } of fresh) {
    const verdict = await scoreCandidate(hit)
    update.run(verdict.score, verdict.reason, id)
    if (verdict.score < MIN_SCORE) {
      db.prepare("UPDATE keyword_candidates SET status='skipped' WHERE id=?").run(id)
      continue
    }
    const drafted = await draftCommentFor(id)
    if (drafted.ok) out.drafted++
  }

  logInfo('discover', `키워드 발굴: 신규 ${out.added}건, 초안 ${out.drafted}건`, {
    keywords: out.keywordsChecked,
    duplicates: out.duplicates,
  })
  return out
}

/* ── 댓글 초안 ────────────────────────────────────────────── */

export type DraftCommentResult =
  | { ok: true; postId: number; text: string; mocked: boolean }
  | { ok: false; error: string }

/**
 * 후보 글에 남길 댓글 초안을 만든다.
 *
 * 남의 글에 대한 답글은 **심사 승인 상태에서만 게시할 수 있다** (그게 곧 이 기능의 전제다).
 * 초안 자체는 만들 수 있지만 미승인 상태에서 게시하면 publisher 가 권한 오류로 실패하므로,
 * 여기서 먼저 막아 실패한 초안이 큐에 쌓이지 않게 한다.
 */
export async function draftCommentFor(candidateId: number): Promise<DraftCommentResult> {
  const c = getCandidate(candidateId)
  if (!c) return { ok: false, error: '후보를 찾을 수 없습니다.' }
  if (c.status === 'responded') return { ok: false, error: '이미 댓글을 단 글입니다.' }
  if (c.draft_post_id) return { ok: false, error: `이미 초안 #${c.draft_post_id} 이 있습니다.` }
  if (!c.text?.trim()) return { ok: false, error: '본문이 없어 댓글을 쓸 수 없습니다.' }
  if (!getSettings().keyword_search_approved) {
    return { ok: false, error: '앱 심사 승인 전에는 남의 글에 댓글을 달 수 없습니다.' }
  }

  const gen = await generateOutboundComment(c.text, c.author_username)
  if (!gen.ok) {
    // 모델이 SKIP 을 냈거나 실패한 경우 — 후보를 건너뛴 것으로 남긴다
    getDb()
      .prepare("UPDATE keyword_candidates SET status='skipped', ai_comment=? WHERE id=?")
      .run(gen.error.slice(0, 300), candidateId)
    return { ok: false, error: gen.error }
  }

  const created = createDraft({
    type: 'reply',
    text: gen.text,
    media_type: 'TEXT',
    reply_to_threads_id: c.threads_media_id,
  })
  if (!created.ok) return { ok: false, error: created.error }

  getDb()
    .prepare("UPDATE keyword_candidates SET status='drafted', draft_post_id=? WHERE id=?")
    .run(created.id, candidateId)

  // 목업 문장은 사람이 반드시 고쳐야 한다 — 자동 모드여도 승인 대기로 되돌린다
  if (gen.mocked && getSettings().auto_publish) {
    getDb().prepare("UPDATE posts SET status='pending' WHERE id=?").run(created.id)
  }

  logInfo('discover', `댓글 초안 #${created.id} (후보 ${candidateId})`, { mocked: gen.mocked })
  return { ok: true, postId: created.id, text: gen.text, mocked: gen.mocked }
}

/** 후보를 건너뛴다 (사람이 보고 판단). */
export function skipCandidate(candidateId: number): { ok: boolean; message: string } {
  const res = getDb()
    .prepare("UPDATE keyword_candidates SET status='skipped' WHERE id=? AND status <> 'responded'")
    .run(candidateId)
  return res.changes === 1
    ? { ok: true, message: '건너뛰기로 표시했습니다.' }
    : { ok: false, message: '이미 댓글을 단 글입니다.' }
}
