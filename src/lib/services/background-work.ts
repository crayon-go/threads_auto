/**
 * 화면 요청과 떼어 낸 느린 작업 — Threads 게시와 답글 초안 생성.
 *
 * Next.js 는 한 탭에서 누른 서버 작업을 한 줄로 세운다. 게시(수 초~수십 초)나 초안 생성(30~60초)을 서버 작업
 * 안에서 기다리면, 그동안 '답글 고치기 → 승인 대기로 저장' 같은 DB 작업까지 줄을 선다. 사용자 지적: "우리 내부에서
 * 수정되는 건데 왜 스레드 API 대기열에 같이 잡히냐." 그래서 버튼은 요청만 DB 에 남기고 바로 끝내고, 실제 일은
 * 서버가 뒤에서 차례로 한다. 게시는 한 번에 하나(순서대로), 초안은 둘씩.
 *
 * 요청은 DB 에 남는다. 서버가 꺼졌다 켜지면 다음 화면 요청 때 `resumeBackgroundWork` 가 이어서 처리한다.
 */
import { after } from 'next/server'
import { getDb } from '@/lib/db'
import { logWarn } from '@/lib/activity-log'
import { SQL_NOW } from '@/lib/time'

const DRAFT_WORKERS = 2
const STALE_MINUTES = 10

let publishing: Promise<void> | null = null
let drafting: Promise<void> | null = null

/** 응답을 보낸 뒤 돌린다. 요청 밖(테스트·스크립트)에서는 바로 띄운다. */
export function inBackground(fn: () => Promise<void>) {
  try {
    after(fn)
  } catch {
    void fn()
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/* ── 게시 ─────────────────────────────────────────────── */

/** 게시 대기열에 넣는다. 앞에 몇 개가 있는지 돌려준다. 승인은 부른 쪽이 먼저 해 둔다. */
export function requestPublish(postId: number, revision: number): { ahead: number } {
  const db = getDb()
  const ahead = db.transaction(() => {
    db.prepare(`UPDATE posts SET publish_requested_at=COALESCE(publish_requested_at, ${SQL_NOW}),
      publish_request_revision=?, publish_error=NULL WHERE id=?`).run(revision, postId)
    return (db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE publish_requested_at IS NOT NULL AND id<>?
      AND (publish_requested_at < (SELECT publish_requested_at FROM posts WHERE id=?)
        OR (publish_requested_at = (SELECT publish_requested_at FROM posts WHERE id=?) AND id < ?))`)
      .get(postId, postId, postId, postId) as { n: number }).n
  }).immediate()
  inBackground(drainPublishes)
  return { ahead }
}

type QueuedPost = { id: number; status: string; content_revision: number; publish_request_revision: number | null }

/** 다음 차례를 가져간다. 다른 곳에서 올리는 중이면 가져가지 않는다 — 게시는 한 번에 하나, 순서대로. */
function claimPublish(): QueuedPost | null {
  const db = getDb()
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM posts WHERE publish_started_at IS NOT NULL LIMIT 1').get()) return null
    const next = db.prepare(`SELECT id,status,content_revision,publish_request_revision FROM posts
      WHERE publish_requested_at IS NOT NULL ORDER BY publish_requested_at, id LIMIT 1`).get() as QueuedPost | undefined
    if (!next) return null
    db.prepare(`UPDATE posts SET publish_started_at=${SQL_NOW} WHERE id=?`).run(next.id)
    return next
  }).immediate()
}

/** 대기열을 순서대로 하나씩 올린다. 이미 돌고 있으면 그 작업을 돌려준다. */
export function drainPublishes(): Promise<void> {
  publishing ??= (async () => {
    try {
      const { publishPost } = await import('@/lib/services/publisher')
      const db = getDb()
      for (let next = claimPublish(); next; next = claimPublish()) {
        let error: string | null = null
        if (next.status === 'approved' && next.content_revision === next.publish_request_revision) {
          try {
            // 대기열은 사람이 버튼으로 넣은 것뿐이다 — 게시 가능 시간을 보지 않는다
            const r = await publishPost(next.id, next.content_revision, { manual: true })
            if (!r.ok) error = r.error
          } catch (e) {
            error = message(e)
            logWarn('publisher', `대기열 게시 실패 #${next.id}`, { error })
          }
        } else if (!['published', 'rejected', 'publishing'].includes(next.status)) {
          // 기다리는 동안 고쳤거나 승인을 철회했다 — 사람이 다시 보고 승인해야 한다
          error = '게시 대기 중에 내용이나 상태가 바뀌어 올리지 않았습니다. 확인하고 다시 게시하세요.'
        }
        db.prepare(`UPDATE posts SET publish_requested_at=NULL, publish_request_revision=NULL, publish_started_at=NULL,
          publish_error=? WHERE id=?`).run(error, next.id)
      }
    } finally {
      publishing = null
    }
  })()
  return publishing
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
  drafting ??= (async () => {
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
      await Promise.all(Array.from({ length: DRAFT_WORKERS }, worker))
    } finally {
      drafting = null
    }
  })()
  return drafting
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
  }
}

export const backgroundActive = (s: BackgroundStatus) =>
  s.publishOrder.length + s.draftOrder.length + s.drafting.length > 0

/** 서버가 꺼졌다 켜져 멈춘 요청을 이어서 처리한다. 화면을 그릴 때 부른다. */
export function resumeBackgroundWork(): void {
  const db = getDb()
  // 게시 하나·초안 하나는 몇 분 안에 끝난다. 그보다 오래 '하는 중' 이면 지난 프로세스가 남긴 것이다
  const stale = `julianday('now','-${STALE_MINUTES} minutes')`
  db.prepare(`UPDATE incoming_replies SET draft_started_at=NULL WHERE julianday(draft_started_at) < ${stale}`).run()
  db.prepare(`UPDATE posts SET publish_started_at=NULL WHERE julianday(publish_started_at) < ${stale}`).run()
  if (!drafting && db.prepare('SELECT 1 FROM incoming_replies WHERE draft_requested_at IS NOT NULL AND draft_started_at IS NULL LIMIT 1').get()) {
    inBackground(drainReplyDrafts)
  }
  if (!publishing && db.prepare('SELECT 1 FROM posts WHERE publish_requested_at IS NOT NULL AND publish_started_at IS NULL LIMIT 1').get()) {
    inBackground(drainPublishes)
  }
}

/** 테스트용 — 돌고 있는 작업이 끝날 때까지 기다린다. */
export async function settleBackgroundWork(): Promise<void> {
  while (publishing || drafting) await Promise.all([publishing, drafting])
}
