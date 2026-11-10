/**
 * 화면 요청과 떼어 낸 느린 작업 — Threads 게시와 답글 초안 생성.
 *
 * Next.js 는 한 탭에서 누른 서버 작업을 한 줄로 세운다. 게시(수 초~수십 초)나 초안 생성(30~60초)을 서버 작업
 * 안에서 기다리면, 그동안 '답글 고치기 → 승인 대기로 저장' 같은 DB 작업까지 줄을 선다. 사용자 지적: "우리 내부에서
 * 수정되는 건데 왜 스레드 API 대기열에 같이 잡히냐." 그래서 버튼은 요청만 DB 에 남기고 바로 끝내고, 실제 일은
 * 서버가 뒤에서 차례로 한다. 게시는 한 번에 하나(순서대로), 초안은 둘씩.
 *
 * 답글은 하나 올린 뒤 1~3분(무작위, 설정에서 바꿈) 쉬고 다음 답글을 올린다. 쉬지 않고 올렸더니 42초 간격으로 10개가 6분 만에 나갔고,
 * 다음 날 계정이 일시정지됐다 — 일정한 간격의 연속 게시는 자동화 탐지가 가장 잘 잡는 패턴이다. 상한은 두지 않는다
 * (사용자가 정한 것). 기다리는 동안 화면에 남은 시간이 보이고, 아직 올리기 시작하지 않은 것은 언제든 취소할 수 있다.
 *
 * 요청은 DB 에 남는다. 서버가 꺼졌다 켜지면 다음 화면 요청 때 `resumeBackgroundWork` 가 이어서 처리한다.
 */
import { after } from 'next/server'
import { getDb } from '@/lib/db'
import { logWarn } from '@/lib/activity-log'
import { SQL_NOW, seoulDateKey, seoulParts, seoulToUtc, toIso } from '@/lib/time'
import { getSettings } from '@/lib/settings'
import { recoverStuckGeneration } from './generation-recovery'
import { replyGapMs } from '@/lib/reply-settings'
import type { PostAngle } from '@/lib/services/content-generator'
import type { VoiceKey } from '@/lib/services/voice'

const DRAFT_WORKERS = 2
const STALE_MINUTES = 10
/** 답글 사이 쉬는 시간 기본값 (무작위). 실제 값은 설정 화면 → 댓글 자동화에서 바꾼다 (replyGapMs). */
export const REPLY_GAP_MS: readonly [number, number] = [1 * 60_000, 3 * 60_000]
/** 화면의 예상 시각 계산용 — 게시 한 건에 걸리는 대략의 시간 */
const PUBLISH_ESTIMATE_MS = 40_000
const GAP_KEY = 'reply_gap_until'

type BackgroundRuntime = { publishing: Promise<void> | null; publishTimer: ReturnType<typeof setTimeout> | null; drafting: Promise<void> | null }
declare global { var __threadsAutoBackgroundRuntime: BackgroundRuntime | undefined }
const runtime = globalThis.__threadsAutoBackgroundRuntime ??= { publishing: null, publishTimer: null, drafting: null }

/** 응답을 보낸 뒤 돌린다. 요청 밖(테스트·스크립트)에서는 바로 띄운다. */
export function inBackground(fn: () => Promise<void>) {
  const run = async () => {
    try { await fn() } catch (error) { reportBackgroundError(error) }
  }
  try {
    after(run)
  } catch {
    void run()
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function reportBackgroundError(error: unknown) {
  try { logWarn('background', '백그라운드 작업이 중단됐습니다. 작업 상태를 확인하세요.', { error: message(error) }) }
  catch { console.error('[background] 작업 및 오류 기록에 실패했습니다.') }
}

/* ── 게시 ─────────────────────────────────────────────── */

/** 게시 대기열에 넣는다. 앞에 몇 개가 있는지 돌려준다. 승인은 부른 쪽이 먼저 해 둔다. */
export function requestPublish(postId: number, revision: number, opts: { auto?: boolean } = {}): { ahead: number } {
  const db = getDb()
  const ahead = db.transaction(() => {
    // 이미 대기열에 있는 글을 사람이 다시 누르면 자동 표시를 지운다 — 사람이 누른 게시는 시간 제한이 없다
    db.prepare(`UPDATE posts SET publish_requested_at=COALESCE(publish_requested_at, ${SQL_NOW}),
      publish_request_revision=?, publish_error=NULL, publish_request_auto=? WHERE id=?`).run(revision, opts.auto ? 1 : 0, postId)
    return (db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE publish_requested_at IS NOT NULL AND id<>?
      AND (publish_requested_at < (SELECT publish_requested_at FROM posts WHERE id=?)
        OR (publish_requested_at = (SELECT publish_requested_at FROM posts WHERE id=?) AND id < ?))`)
      .get(postId, postId, postId, postId) as { n: number }).n
  }).immediate()
  inBackground(drainPublishes)
  return { ahead }
}

type QueuedPost = { id: number; type: string; status: string; content_revision: number; publish_request_revision: number | null }

/** 다음 답글을 올려도 되는 시각 (ms). 없으면 0. */
export function replyGapUntil(): number {
  const row = getDb().prepare('SELECT value FROM work_state WHERE key=?').get(GAP_KEY) as { value: string } | undefined
  const at = row ? Date.parse(row.value) : NaN
  return Number.isFinite(at) ? at : 0
}

function startReplyGap(random = Math.random) {
  const [min, max] = replyGapMs()
  const until = new Date(Date.now() + min + Math.floor(random() * (max - min + 1))).toISOString()
  getDb().prepare('INSERT INTO work_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(GAP_KEY, until)
}

/**
 * 다음 차례를 가져간다. 다른 곳에서 올리는 중이면 가져가지 않는다 — 게시는 한 번에 하나, 순서대로.
 * 맨 앞이 답글인데 쉬는 시간이 남았으면 그만큼 기다리라고 돌려준다.
 */
/** 대기열에 남은 것이 있고 지금 올릴 수 있는 시간이면 대기열을 돌린다 (이미 돌고 있으면 그대로) */
export function kickPublishQueue(): void {
  const waiting = getDb().prepare('SELECT 1 FROM posts WHERE publish_requested_at IS NOT NULL AND publish_started_at IS NULL LIMIT 1').get()
  if (waiting && !msUntilActiveHours()) inBackground(drainPublishes)
}

/** 지금이 게시 가능 시간 밖이면 다음 시작까지 남은 ms, 안이면 0 */
export function msUntilActiveHours(now = new Date()): number {
  const { active_hours_start: start, active_hours_end: end } = getSettings()
  const local = seoulParts(now)
  if (local.hour >= start && local.hour < end) return 0
  const day = local.hour >= end ? seoulDateKey(new Date(now.getTime() + 86_400_000)) : local.date
  return Math.max(0, seoulToUtc(day, start, 0).getTime() - now.getTime())
}

function claimPublish(): QueuedPost | { waitMs: number } | null {
  const db = getDb()
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM posts WHERE publish_started_at IS NOT NULL LIMIT 1').get()) return null
    // 게시 가능 시간 밖이면 자동으로 넣은 것(자동 답글)은 아침까지 두고, 사람이 누른 것만 올린다
    const closed = msUntilActiveHours()
    // 열려 있어도, 오늘 열리기 전에 만든 자동 답글은 올리지 않는다 — 댓글 확인이 지금 시각에 맞게 다시 만든다 (reply-freshness)
    const opened = closed ? null : toIso(seoulToUtc(seoulDateKey(), getSettings().active_hours_start, 0))
    const next = db.prepare(`SELECT id,type,status,content_revision,publish_request_revision FROM posts
      WHERE publish_requested_at IS NOT NULL ${closed ? 'AND publish_request_auto=0'
        : `AND NOT (publish_request_auto=1 AND type='reply' AND julianday(COALESCE(content_checked_at, created_at)) < julianday('${opened}'))`}
      ORDER BY publish_requested_at, id LIMIT 1`).get() as QueuedPost | undefined
    if (!next) {
      const waiting = closed && db.prepare('SELECT 1 FROM posts WHERE publish_requested_at IS NOT NULL LIMIT 1').get()
      return waiting ? { waitMs: closed } : null
    }
    const wait = next.type === 'reply' ? replyGapUntil() - Date.now() : 0
    if (wait > 0) return { waitMs: wait }
    db.prepare(`UPDATE posts SET publish_started_at=${SQL_NOW} WHERE id=?`).run(next.id)
    return next
  }).immediate()
}

/** 쉬는 시간이 끝나면 다시 돈다. 이미 걸어 둔 타이머가 있으면 그대로 둔다. */
function wakeAfter(ms: number) {
  if (runtime.publishTimer) return
  runtime.publishTimer = setTimeout(() => {
    runtime.publishTimer = null
    void drainPublishes().catch(reportBackgroundError)
  }, Math.max(ms, 0) + 200)
}

/** 대기열을 순서대로 하나씩 올린다. 이미 돌고 있으면 그 작업을 돌려준다. */
export function drainPublishes(): Promise<void> {
  runtime.publishing ??= (async () => {
    try {
      const { publishPost } = await import('@/lib/services/publisher')
      const db = getDb()
      for (let next = claimPublish(); next; next = claimPublish()) {
        if ('waitMs' in next) { wakeAfter(next.waitMs); break }
        let error: string | null = null
        let sent = false
        if (next.status === 'approved' && next.content_revision === next.publish_request_revision) {
          try {
            // 대기열은 사람이 버튼으로 넣은 것뿐이다 — 게시 가능 시간을 보지 않는다
            const r = await publishPost(next.id, next.content_revision, { manual: true })
            if (!r.ok) error = r.error
            sent = r.ok
          } catch (e) {
            error = message(e)
            logWarn('publisher', `대기열 게시 실패 #${next.id}`, { error })
          }
        } else if (!['published', 'rejected', 'publishing'].includes(next.status)) {
          // 기다리는 동안 고쳤거나 승인을 철회했다 — 사람이 다시 보고 승인해야 한다
          error = '게시 대기 중에 내용이나 상태가 바뀌어 올리지 않았습니다. 확인하고 다시 게시하세요.'
        }
        db.transaction(() => {
          db.prepare(`UPDATE posts SET publish_requested_at=NULL, publish_request_revision=NULL, publish_started_at=NULL, publish_request_auto=0,
            publish_error=? WHERE id=?`).run(error, next.id)
          // 실제로 올라간 답글 뒤에만 쉰다 — 실패한 것은 Threads 에 아무것도 나가지 않았다
          if (sent && next.type === 'reply') startReplyGap()
        }).immediate()
      }
    } finally {
      runtime.publishing = null
    }
  })()
  return runtime.publishing
}

/**
 * 게시 대기를 취소한다 — 쉬는 중인 맨 앞, 가운데, 맨 뒤 어느 것이든. 글은 승인 대기로 돌아간다 (다시 승인하고 게시하면 된다).
 * 이미 Threads 로 올리기 시작한 것은 취소하지 않는다 — 중간에 끊으면 올라갔는지 알 수 없다.
 */
export function cancelPublish(postId: number): { ok: boolean; message: string } {
  const db = getDb()
  const result = db.transaction(() => {
    const post = db.prepare('SELECT status, publish_requested_at, publish_started_at FROM posts WHERE id=?').get(postId) as
      { status: string; publish_requested_at: string | null; publish_started_at: string | null } | undefined
    if (!post?.publish_requested_at) return { ok: false, message: '게시 대기 중인 글이 아닙니다. 화면을 새로고침하세요.' }
    if (post.publish_started_at || post.status === 'publishing') return { ok: false, message: '이미 올리는 중이라 취소할 수 없습니다. 잠시 후 결과를 확인하세요.' }
    db.prepare(`UPDATE posts SET publish_requested_at=NULL, publish_request_revision=NULL, publish_error=NULL, publish_request_auto=0,
      status=CASE WHEN status='approved' THEN 'pending' ELSE status END,
      content_revision=content_revision+CASE WHEN status='approved' THEN 1 ELSE 0 END,
      publish_checked_at=NULL, updated_at=${SQL_NOW}
      WHERE id=? AND publish_started_at IS NULL`).run(postId)
    return { ok: true, message: '게시를 취소했습니다. 승인 대기로 돌아갔습니다.' }
  }).immediate()
  // Cancelling the waiting reply may expose a feed post that needs no reply gap.
  if (result.ok) inBackground(drainPublishes)
  return result
}

/**
 * 대기열 글마다 언제 올라갈지. 맨 앞 답글은 쉬는 시간이 끝나는 정확한 시각이고(exact) 화면이 초 단위로 센다.
 * 그 뒤는 시각 대신 앞에 몇 개가 있는지(ahead)만 보여 준다 (at 은 참고용 예상). started 면 지금 올리는 중이다.
 */
export type PublishEta = { at: string | null; exact: boolean; started: boolean; ahead: number }

export function publishEtas(now = Date.now()): Map<number, PublishEta> {
  const rows = getDb().prepare(`SELECT id, type, publish_started_at FROM posts WHERE publish_requested_at IS NOT NULL
    ORDER BY publish_requested_at, id`).all() as { id: number; type: string; publish_started_at: string | null }[]
  const out = new Map<number, PublishEta>()
  const [gapMin, gapMax] = replyGapMs()
  const avgGap = (gapMin + gapMax) / 2
  let cursor = now
  let gapUntil = replyGapUntil()
  let first = true
  let ahead = 0
  for (const r of rows) {
    if (r.publish_started_at) {
      out.set(r.id, { at: null, exact: false, started: true, ahead: ahead++ })
      cursor = now + PUBLISH_ESTIMATE_MS
      if (r.type === 'reply') gapUntil = cursor + avgGap
      first = false
      continue
    }
    const at = r.type === 'reply' ? Math.max(cursor, gapUntil) : cursor
    out.set(r.id, { at: new Date(at).toISOString(), exact: first, started: false, ahead: ahead++ })
    first = false
    cursor = at + PUBLISH_ESTIMATE_MS
    if (r.type === 'reply') gapUntil = cursor + avgGap
  }
  return out
}

/* ── 답글 초안 ─────────────────────────────────────────── */

/**
 * 답글 초안 대기열에 넣는다. bulk 면 묶음 번호를 붙여 진행률을 센다. 이미 대기 중인 댓글은 다시 넣지 않는다.
 * 넣은 개수와, 그 앞에 기다리는 개수를 돌려준다.
 */
export function requestDrafts(replyIds: number[], opts: { bulk?: boolean } = {}): { added: number; ahead: number } {
  const db = getDb()
  const result = db.transaction(() => {
    const ahead = (db.prepare('SELECT COUNT(*) AS n FROM incoming_replies WHERE draft_requested_at IS NOT NULL').get() as { n: number }).n
    const batch = opts.bulk
      ? ((db.prepare('SELECT MAX(draft_batch) AS b FROM incoming_replies').get() as { b: number | null }).b ?? 0) + 1
      : null
    const mark = db.prepare(`UPDATE incoming_replies SET draft_requested_at=${SQL_NOW}, draft_started_at=NULL, draft_finished_at=NULL,
      draft_outcome=NULL, draft_error=NULL, draft_batch=? WHERE id=? AND draft_requested_at IS NULL`)
    let added = 0
    for (const id of replyIds) added += mark.run(batch, id).changes
    return { added, ahead }
  }).immediate()
  if (result.added) inBackground(drainReplyDrafts)
  return result
}

/** 아직 시작하지 않은 요청을 지운다 ('멈추기'). 만드는 중인 것은 끝까지 간다. */
export function cancelQueuedDrafts(): number {
  return getDb().prepare(`UPDATE incoming_replies SET draft_requested_at=NULL, draft_batch=NULL
    WHERE draft_requested_at IS NOT NULL AND draft_started_at IS NULL`).run().changes
}

function claimDraft(): number | null {
  const db = getDb()
  return db.transaction(() => {
    const row = db.prepare(`SELECT id FROM incoming_replies WHERE draft_requested_at IS NOT NULL AND draft_started_at IS NULL
      ORDER BY draft_requested_at, id LIMIT 1`).get() as { id: number } | undefined
    if (!row) return null
    db.prepare(`UPDATE incoming_replies SET draft_started_at=${SQL_NOW} WHERE id=?`).run(row.id)
    return row.id
  }).immediate()
}

/** 대기열의 초안을 둘씩 만든다. 이미 돌고 있으면 그 작업을 돌려준다. */
export function drainReplyDrafts(): Promise<void> {
  runtime.drafting ??= (async () => {
    try {
      const { draftRequestedReply } = await import('@/lib/services/reply-monitor')
      const db = getDb()
      const finish = db.prepare(`UPDATE incoming_replies SET draft_requested_at=NULL, draft_started_at=NULL,
        draft_finished_at=${SQL_NOW}, draft_outcome=?, draft_error=? WHERE id=?`)
      const worker = async () => {
        for (let id = claimDraft(); id !== null; id = claimDraft()) {
          let outcome: 'made' | 'skipped' | 'flagged' | 'failed'
          let error: string | null
          try {
            const r = await draftRequestedReply(id)
            outcome = r.ok ? 'made' : r.flagged ? 'flagged' : r.skipped ? 'skipped' : 'failed'
            error = r.ok ? (r.reviewReason ? `검토 필요: ${r.reviewReason}` : null) : r.error
          } catch (e) {
            outcome = 'failed'
            error = message(e)
            logWarn('replies', `대기열 초안 실패 (댓글 ${id})`, { error })
          }
          finish.run(outcome, error, id)
        }
      }
      // A storage error in one worker must not release the lock while its sibling
      // is still generating (otherwise the next request starts extra paid workers).
      const results = await Promise.allSettled(Array.from({ length: DRAFT_WORKERS }, worker))
      const failed = results.find((result) => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    } finally {
      runtime.drafting = null
    }
  })()
  return runtime.drafting
}

/* ── 글 다시 생성 ──────────────────────────────────────── */

export type RegenerateOptions = { angle?: PostAngle; voice?: VoiceKey; extraInstruction?: string; expectedRevision: number; preserveTopic?: boolean }

/**
 * 글 본문을 뒤에서 다시 쓴다. 생성 표시(generation_token)는 돌아가기 전에 잡는다 — 그래야 화면이 바로 '생성 중' 을 그린다.
 * 표시를 잡지 못했으면(다른 생성 중·글이 바뀜) 그 이유를 바로 돌려준다. 실패는 글의 error 에 남겨 카드가 보여 준다.
 */
export async function requestRegenerate(postId: number, opts: RegenerateOptions): Promise<{ ok: true } | { ok: false; error: string }> {
  const { regeneratePost } = await import('@/lib/services/content-generator')
  const db = getDb()
  const state = () => db.prepare('SELECT generation_token, content_revision FROM posts WHERE id=?').get(postId) as
    { generation_token: string | null; content_revision: number } | undefined
  if (state()?.generation_token) return { ok: false, error: '이미 본문을 만드는 중입니다. 끝나면 카드가 바뀝니다.' }
  const run = regeneratePost(postId, opts).catch((error: unknown) => ({ ok: false as const, error: message(error) }))
  const claimed = state()
  if (!claimed?.generation_token) {
    const r = await run
    return r.ok ? { ok: true } : { ok: false, error: r.error }
  }
  inBackground(async () => {
    let error: string | null = null
    try {
      const r = await run
      if (!r.ok) error = r.error
    } catch (e) {
      error = message(e)
    }
    if (!error) return
    logWarn('generator', `뒤에서 다시 생성 실패 #${postId}`, { error })
    // 그사이 사람이 고쳤으면(판이 바뀌었으면) 덮지 않는다
    db.prepare(`UPDATE posts SET error=?, updated_at=${SQL_NOW} WHERE id=? AND generation_token IS NULL AND content_revision=?`)
      .run(`다시 생성하지 못했습니다: ${error}`, postId, claimed.content_revision)
  })
  return { ok: true }
}

/* ── 화면이 보는 상태 ─────────────────────────────────── */

export type BatchProgress = { total: number; done: number; made: number; skipped: number; flagged: number; failed: number }

export type BackgroundStatus = {
  /** 게시 대기 순서 (post id) */
  publishOrder: number[]
  /** 초안 대기 순서 (댓글 id). 만드는 중인 것은 drafting 에 */
  draftOrder: number[]
  drafting: number[]
  /** 마지막 '모두 만들기' 묶음 — 아직 남은 게 있을 때만 */
  batch: BatchProgress | null
  /** 만드는 중인 글 후보 묶음 수 (메시지 승인 큐의 여러 개 생성) */
  candidateBatches: number
  /** 본문을 만드는 중인 글 수 (다시 생성 등) */
  generating: number
}

export function backgroundStatus(): BackgroundStatus {
  const db = getDb()
  const ids = (sql: string) => (db.prepare(sql).all() as { id: number }[]).map((r) => r.id)
  const latest = (db.prepare('SELECT MAX(draft_batch) AS b FROM incoming_replies').get() as { b: number | null }).b
  let batch: BatchProgress | null = null
  if (latest !== null) {
    const b = db.prepare(`SELECT COUNT(*) AS total, SUM(draft_requested_at IS NULL) AS done,
      SUM(draft_outcome='made') AS made, SUM(draft_outcome='skipped') AS skipped,
      SUM(draft_outcome='flagged') AS flagged, SUM(draft_outcome='failed') AS failed
      FROM incoming_replies WHERE draft_batch=?`).get(latest) as Record<keyof BatchProgress, number | null>
    const p = Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v ?? 0])) as BatchProgress
    if (p.total > 0) batch = p
  }
  return {
    publishOrder: ids('SELECT id FROM posts WHERE publish_requested_at IS NOT NULL ORDER BY publish_requested_at, id'),
    draftOrder: ids('SELECT id FROM incoming_replies WHERE draft_requested_at IS NOT NULL AND draft_started_at IS NULL ORDER BY draft_requested_at, id'),
    drafting: ids('SELECT id FROM incoming_replies WHERE draft_started_at IS NOT NULL'),
    batch,
    candidateBatches: (db.prepare(`SELECT COUNT(*) AS n FROM candidate_batches WHERE finished_at IS NULL
      AND julianday(created_at) >= julianday('now','-30 minutes')`).get() as { n: number }).n,
    generating: (db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE generation_token IS NOT NULL
      AND julianday(generation_started_at) >= julianday('now','-30 minutes')`).get() as { n: number }).n,
  }
}

export const backgroundActive = (s: BackgroundStatus) =>
  s.publishOrder.length + s.draftOrder.length + s.drafting.length + s.candidateBatches + s.generating > 0

/** 서버가 꺼졌다 켜져 멈춘 요청을 이어서 처리한다. 화면을 그릴 때 부른다. */
/**
 * @param opts.boot 서버가 막 켜졌다 — 이 프로세스에서 돌던 일이 없으니 '하는 중' 표시는 모두 지난 프로세스가 남긴 것이다.
 *   기다리지 않고 바로 정리하고, 만들다 끊긴 초안은 다시 대기열에 넣어 이어서 만든다 (2026-11-10 사용자: 껐다 켜도 이어서).
 */
export function resumeBackgroundWork(opts: { boot?: boolean } = {}): void {
  const db = getDb()
  recoverStuckGeneration(opts.boot ? 0 : undefined)
  // 게시 하나·초안 하나는 몇 분 안에 끝난다. 그보다 오래 '하는 중' 이면 지난 프로세스가 남긴 것이다
  const stale = opts.boot ? "julianday('now','+1 minute')" : `julianday('now','-${STALE_MINUTES} minutes')`
  if (!runtime.drafting) {
    // 이미 초안이 저장됐으면 끝난 것으로, 아니면 대기열 맨 앞으로 되돌려 다시 만든다 (AI 호출이 한 번 더 들 수는 있다)
    db.prepare(`UPDATE incoming_replies SET draft_started_at=NULL,draft_requested_at=NULL,draft_finished_at=${SQL_NOW},
      draft_outcome='made', draft_error=NULL
      WHERE julianday(draft_started_at) < ${stale}
        AND EXISTS(SELECT 1 FROM posts p WHERE p.id=incoming_replies.replied_post_id AND trim(p.text)<>'' AND p.status<>'rejected')`).run()
    db.prepare(`UPDATE incoming_replies SET draft_started_at=NULL WHERE julianday(draft_started_at) < ${stale}`).run()
  }
  if (!runtime.publishing) {
    db.prepare(`UPDATE posts SET status='failed',publication_uncertain=1,
      error='게시 작업이 중단되어 실제 게시 여부 확인이 필요합니다. 자동 재게시하지 않습니다.',updated_at=${SQL_NOW}
      WHERE status='publishing' AND julianday(publish_started_at)<${stale}`).run()
    db.prepare(`UPDATE posts SET publish_started_at=NULL WHERE julianday(publish_started_at) < ${stale}`).run()
  }
  if (!runtime.drafting && db.prepare('SELECT 1 FROM incoming_replies WHERE draft_requested_at IS NOT NULL AND draft_started_at IS NULL LIMIT 1').get()) {
    inBackground(drainReplyDrafts)
  }
  if (!runtime.publishing && !runtime.publishTimer && db.prepare('SELECT 1 FROM posts WHERE publish_requested_at IS NOT NULL AND publish_started_at IS NULL LIMIT 1').get()) {
    inBackground(drainPublishes)
  }
}

/** 테스트용 — 돌고 있는 작업이 끝날 때까지 기다린다. 쉬는 시간 타이머는 기다리지 않고 지운다. */
export async function settleBackgroundWork(): Promise<void> {
  while (runtime.publishing || runtime.drafting) await Promise.all([runtime.publishing, runtime.drafting])
  if (runtime.publishTimer) { clearTimeout(runtime.publishTimer); runtime.publishTimer = null }
}
