/**
 * 사진 변형 대기열.
 *
 * 왜 대기열인가
 *   변형 1장은 ~114초·~$0.26 이다. 카드의 '변형 만들기' 가 Server Action 안에서 곧바로
 *   생성하던 시절에는 두 가지가 겹쳐 사용자가 "삭제가 안 된다" 를 겪었다:
 *   1. 브라우저(Next.js 라우터)는 Server Action 을 **한 번에 하나씩** 보낸다. 변형 두 장을
 *      누르면 4분 동안 그 뒤에 누른 삭제·분류가 전부 줄을 선다.
 *   2. Azure 쿼터는 분당 5장이라, 누르는 만큼 동시에 쏘면 429 로 되돌아온다.
 *   그래서 요청은 "대기열에 넣는다" 로 즉시 끝내고, 실행은 여기서 **동시 5장** 까지만 돌린다.
 *   나머지는 순서대로 기다리다 자리가 나면 시작한다. 화면은 진행 상황을 폴링한다.
 *
 * 취소
 *   대기 중이면 빼기만 하고, 실행 중이면 AbortController 로 요청을 끊는다. 사진을 지울 때도
 *   같은 경로로 먼저 취소한다 — 지워진 사진의 변형본이 media/generated 에 남지 않게.
 *
 * 전역에 두는 이유
 *   실행은 요청 밖(void)에서 돌고 화면은 다른 요청으로 물어 오므로 같은 객체를 봐야 한다.
 *   dev HMR 로 모듈이 다시 평가돼도 실행 중인 작업을 잃지 않는다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { getSettings } from '@/lib/settings'
import {
  MAX_VARIATION_ATTEMPTS,
  ensureVariation,
  variationPath,
  type MediaAssetRow,
  type VariationOutcome,
} from '@/lib/services/media-manager'
import { USABLE_SCREEN_SQL } from '@/lib/services/media-screener'
import { bindActiveVariantToPendingPosts } from '@/lib/services/media-bindings'
import { recoverStuckVariations, type VariationFix, type VariationRefine } from '@/lib/services/media-variants'
import { clearResume, loadResume, saveResume } from '@/lib/services/resume-state'

/** 동시에 돌리는 변형 수. Azure 기본 쿼터(분당 5장)와 1장당 ~2분을 곱하면 여유가 있다. */
export const VARIATION_CONCURRENCY = 5

type Job = {
  assetId: number
  filename: string
  state: 'queued' | 'running'
  /** 사람이 눌렀으면 실패 한도를 무시한다. 잡이 넣은 것은 한도를 지킨다 */
  force: boolean
  /** 추가 변형이면 기준 변형본과 수정 요청 */
  refine: VariationRefine | null
  /** AI 티로 원본에서 다시 만드는 것이면 검사가 찾은 부분 */
  fix: VariationFix | null
  queuedAt: number
  startedAt: number | null
  controller: AbortController
}

/** 끝난 작업의 결과. 카드가 "변형을 만들었습니다 / 필터에 막혔습니다" 를 보여 주는 데 쓴다 */
export type VariationResult = { assetId: number; ok: boolean; message: string; at: number }

type QueueState = { jobs: Map<number, Job>; recent: VariationResult[] }

declare global {
  var __threadsAutoVariationQueue: QueueState | undefined
}

function state(): QueueState {
  if (!globalThis.__threadsAutoVariationQueue) {
    globalThis.__threadsAutoVariationQueue = { jobs: new Map(), recent: [] }
  }
  return globalThis.__threadsAutoVariationQueue
}

/** 결과는 10분만 들고 있다 — 화면이 한 번 보여 주면 충분하고, 무한히 쌓이면 안 된다 */
const RECENT_TTL_MS = 10 * 60_000

function remember(result: Omit<VariationResult, 'at'>) {
  const s = state()
  const now = Date.now()
  s.recent = s.recent.filter((r) => r.assetId !== result.assetId && now - r.at < RECENT_TTL_MS)
  s.recent.push({ ...result, at: now })
}

/* ── 화면용 조회 ──────────────────────────────────────────── */

export type VariationJobView = {
  assetId: number
  filename: string
  state: 'queued' | 'running'
  /** 대기 중일 때 몇 번째인지 (1부터). 실행 중이면 0 */
  position: number
  /** 실행 시작 시각(epoch ms). 대기 중이면 null */
  startedAt: number | null
  /** 수정 요청을 반영하는 추가 변형인지 */
  refine: boolean
}

export type VariationProgress = {
  jobs: VariationJobView[]
  recent: VariationResult[]
  concurrency: number
}

export function variationProgress(): VariationProgress {
  const s = state()
  const now = Date.now()
  s.recent = s.recent.filter((r) => now - r.at < RECENT_TTL_MS)
  let position = 0
  const jobs: VariationJobView[] = []
  for (const j of s.jobs.values()) {
    jobs.push({
      assetId: j.assetId,
      filename: j.filename,
      state: j.state,
      position: j.state === 'queued' ? ++position : 0,
      startedAt: j.startedAt,
      refine: j.refine !== null,
    })
  }
  return { jobs, recent: s.recent, concurrency: VARIATION_CONCURRENCY }
}

export function isVariationQueued(assetId: number): boolean {
  return state().jobs.has(assetId)
}

/* ── 넣기 · 취소 ──────────────────────────────────────────── */

export type EnqueueResult =
  | { ok: true; started: boolean; running: number; queued: number }
  | { ok: false; message: string }

/**
 * 변형을 대기열에 넣는다. 자리가 있으면 바로 시작한다. 즉시 돌아온다.
 * 이미 들어 있으면 그대로 두고 알려 준다 (두 번 눌러도 두 번 만들지 않는다).
 */
export function enqueueVariation(
  assetId: number,
  opts: { force?: boolean; refine?: VariationRefine; fix?: VariationFix } = {},
): EnqueueResult {
  recoverStuckVariations(assetId)
  const s = state()
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }
  if (asset.deleted_at || asset.status === 'used') return { ok: false, message: '삭제했거나 이미 사용한 사진은 변형하지 않습니다.' }
  if (asset.kind !== 'image') return { ok: false, message: '비디오는 변형하지 않습니다.' }
  if (opts.refine) {
    // 같은 사진에는 작업이 하나만 들어간다. 조용히 무시하면 적은 수정 요청이 사라진 줄 모른다.
    if (s.jobs.has(assetId)) return { ok: false, message: '이 사진의 변형이 아직 진행 중입니다. 끝난 뒤 다시 요청하세요.' }
    if (asset.active_variant_id !== opts.refine.baseVariantId) {
      return { ok: false, message: '선택된 변형본이 바뀌었습니다. 화면을 새로고침한 뒤 다시 요청하세요.' }
    }
  }

  if (!s.jobs.has(assetId)) {
    s.jobs.set(assetId, {
      assetId,
      filename: asset.filename,
      state: 'queued',
      force: opts.force ?? false,
      refine: opts.refine ?? null,
      fix: opts.fix ?? null,
      queuedAt: Date.now(),
      startedAt: null,
      controller: new AbortController(),
    })
  }
  persistQueue()
  // Let a requesting generator unwind its temporary reservation/lease before starting paid work.
  setTimeout(pump, 0)

  const job = s.jobs.get(assetId)
  const counts = countJobs()
  return { ok: true, started: job?.state === 'running', ...counts }
}

/**
 * 한 장을 취소한다. 대기 중이면 빼고, 실행 중이면 요청을 끊는다.
 * 실행 중이던 요청은 Azure 쪽에서 이미 과금됐을 수 있다 — 화면에도 그렇게 적는다.
 */
export function cancelVariation(assetId: number): { ok: boolean; message: string } {
  const s = state()
  const job = s.jobs.get(assetId)
  if (!job) return { ok: false, message: '진행 중인 변형이 없습니다.' }
  if (job.state === 'queued') {
    s.jobs.delete(assetId)
    persistQueue()
    pump()
    return { ok: true, message: '대기열에서 뺐습니다.' }
  }
  job.controller.abort()
  // 실행 루프가 'cancelled' 를 받아 목록에서 지운다
  return { ok: true, message: '요청을 끊었습니다.' }
}

/** 전부 취소한다. 대기 중은 빼고 실행 중은 끊는다. */
export function cancelAllVariations(): { ok: boolean; message: string; cancelled: number } {
  const s = state()
  if (s.jobs.size === 0) return { ok: false, message: '진행 중인 변형이 없습니다.', cancelled: 0 }
  let queued = 0
  let running = 0
  for (const job of [...s.jobs.values()]) {
    if (job.state === 'queued') {
      s.jobs.delete(job.assetId)
      queued++
    } else {
      job.controller.abort()
      running++
    }
  }
  persistQueue()
  logInfo('media', `변형 모두 취소: 대기 ${queued}장 제거, 진행 중 ${running}장 중단`)
  return {
    ok: true,
    cancelled: queued + running,
    message: `${queued + running}장을 취소했습니다.${running ? ` 진행 중이던 ${running}장은 요청을 끊었습니다.` : ''}`,
  }
}

function countJobs(): { running: number; queued: number } {
  let running = 0
  let queued = 0
  for (const j of state().jobs.values()) {
    if (j.state === 'running') running++
    else queued++
  }
  return { running, queued }
}

/**
 * AI 티로 원본에서 다시 만든 뒤 — 새 변형본을 곧바로 다시 검사한다. 검사가 다시 AI 티를 찾으면 그때 격리한다
 * (media-screener). 다시 만들지 못했으면 표시를 남기고 격리한다. 한 번만 다시 만든다 (사용자, 2026-11-10).
 */
async function finishAiLookRetry(assetId: number, r: VariationOutcome): Promise<void> {
  const db = getDb()
  if (r.status === 'created') {
    db.prepare(`UPDATE media_assets SET screen_state='pending', screen_reason=NULL, screened_at=NULL
      WHERE id=? AND ai_look_state='retrying'`).run(assetId)
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
    if (!asset) return
    const { screenAsset } = await import('@/lib/services/media-screener')
    await screenAsset(asset).catch((e) => logWarn('media', `AI 티 재검사 실패 #${assetId}: ${e instanceof Error ? e.message : String(e)}`))
    return
  }
  if (r.status === 'cancelled') return
  const reason = 'reason' in r ? r.reason : '다시 만들지 못했습니다.'
  db.prepare(`UPDATE media_assets SET ai_look_state='failed', screen_state='blocked',
      screen_reason='AI 티: ' || COALESCE(ai_look_reason, ?)
    WHERE id=? AND ai_look_state='retrying'`).run(reason, assetId)
}

/* ── 실행 ─────────────────────────────────────────────────── */

/** 자리가 나는 만큼 대기 중인 것을 시작한다. 넣을 때·끝날 때·취소할 때 부른다. */
function pump() {
  const s = state()
  let running = countJobs().running
  for (const job of s.jobs.values()) {
    if (running >= VARIATION_CONCURRENCY) break
    if (job.state !== 'queued') continue
    job.state = 'running'
    job.startedAt = Date.now()
    running++
    void runJob(job)
  }
}

/**
 * 새로 만든 변형본을 바로 검사한다 (2026-11-17). 전에는 AI 티 재생성 때만 다시 검사해서, 인물 변형본 194장 중 186장은
 * 검사가 원본만 보고 변형본은 한 번도 보지 않았다. 실제로 올라가는 것은 변형본이다.
 * 검사가 AI 티를 찾으면 media-screener 가 원본에서 한 번 다시 만든다.
 */
async function screenNewVariant(assetId: number): Promise<void> {
  const db = getDb()
  if (!getSettings().media_screen_enabled) return
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
  if (!asset || asset.deleted_at) return
  const { screenAsset } = await import('@/lib/services/media-screener')
  try {
    await screenAsset(asset)
  } catch (e) {
    logWarn('media', `새 변형본 검사 실패 #${assetId}: ${e instanceof Error ? e.message : String(e)}`)
    // 대기 사진만 검사 대기로 돌린다 — 정한 시각의 자동 검사가 다시 본다. 글에 붙은 사진은 자동 검사 대상이 아니라 그대로 둔다
    db.prepare(`UPDATE media_assets SET screen_state='pending', screen_reason=NULL, screened_at=NULL
      WHERE id=? AND status='inbox' AND deleted_at IS NULL`).run(assetId)
  }
}

async function runJob(job: Job) {
  const s = state()
  try {
    const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(job.assetId) as
      | MediaAssetRow
      | undefined
    if (!asset) {
      // 대기하는 동안 지워졌다
      remember({ assetId: job.assetId, ok: false, message: '사진이 지워져 변형을 건너뛰었습니다.' })
      return
    }

    const r = await ensureVariation(asset, {
      force: job.force, signal: job.controller.signal, refine: job.refine ?? undefined, fix: job.fix ?? undefined,
    })
    if (job.fix) await finishAiLookRetry(job.assetId, r)
    else if (r.status === 'created') await screenNewVariant(job.assetId)

    // Registered variants are immutable history. Never unlink them from queue completion.
    if ((r.status === 'created' || r.status === 'cached') && !job.controller.signal.aborted) {
      getDb().transaction(() => bindActiveVariantToPendingPosts(job.assetId)).immediate()
      // 변형이 끝난 원본은 origin 으로, 예전 변형본은 하위 폴더로 (글에 붙어 있으면 올라간 뒤에)
      const { organizeAsset } = await import('@/lib/services/media-folders')
      await organizeAsset(job.assetId).catch((error) => logError('media', `사진 #${job.assetId} 폴더 정리 실패`, { error }))
    }
    remember({ assetId: job.assetId, ...describe(r, job.filename, Boolean(job.refine)) })
  } catch (e) {
    logError('media', `변형 작업 예외: ${job.filename}`, { error: e })
    remember({ assetId: job.assetId, ok: false, message: '변형 중 예외가 났습니다. 로그를 확인하세요.' })
  } finally {
    s.jobs.delete(job.assetId)
    persistQueue()
    pump()
  }
}

/* ── 서버를 껐다 켜도 이어서 ─────────────────────────────────── */

type SavedJob = { assetId: number; force: boolean; refine: VariationRefine | null; fix: VariationFix | null }

/** 대기열을 DB 에 적어 둔다 — 서버가 꺼지면 메모리의 대기열은 사라진다 */
function persistQueue(): void {
  const jobs: SavedJob[] = [...state().jobs.values()].map((j) => ({ assetId: j.assetId, force: j.force, refine: j.refine, fix: j.fix }))
  try {
    if (jobs.length) saveResume('variation-queue', jobs)
    else clearResume('variation-queue')
  } catch {
    // 기록에 실패해도 변형 작업은 계속한다
  }
}

/**
 * 켜질 때 — 꺼지기 전 대기열(돌던 것 포함)을 다시 넣는다. AI 티로 '다시 만드는 중' 이던 사진은
 * 다시 만든 변형본이 이미 있으면 검사만 다시 하고(한 번만 다시 만든다), 없으면 다시 만들기를 다시 넣는다.
 */
export async function restoreVariationQueue(): Promise<{ requeued: number; rescreened: number }> {
  recoverStuckVariations()
  let requeued = 0
  for (const j of loadResume<SavedJob[]>('variation-queue') ?? []) {
    if (enqueueVariation(j.assetId, { force: j.force, refine: j.refine ?? undefined, fix: j.fix ?? undefined }).ok) requeued++
  }
  let rescreened = 0
  const retrying = getDb().prepare(`SELECT a.*, (SELECT MAX(v.created_at) FROM media_variants v WHERE v.id=a.active_variant_id) AS variant_at
    FROM media_assets a WHERE a.ai_look_state='retrying' AND a.deleted_at IS NULL`).all() as (MediaAssetRow & { variant_at: string | null })[]
  for (const a of retrying) {
    if (state().jobs.has(a.id)) continue
    const remade = a.variant_at && a.ai_look_retried_at && Date.parse(a.variant_at) > Date.parse(a.ai_look_retried_at)
    if (remade) {
      await finishAiLookRetry(a.id, { status: 'created', path: '' })
      rescreened++
    } else if (enqueueVariation(a.id, { force: true, fix: { aiLook: a.ai_look_reason ?? 'AI 로 만든 티가 납니다.' } }).ok) {
      requeued++
    }
  }
  if (requeued || rescreened) logInfo('media', `서버를 다시 켜 사진 변형 ${requeued}장을 이어서 하고, ${rescreened}장은 다시 검사했습니다`)
  return { requeued, rescreened }
}

function describe(r: VariationOutcome, filename: string, refine: boolean): { ok: boolean; message: string } {
  switch (r.status) {
    case 'created':
      logInfo('media', `${refine ? '추가 변형' : '변형'} 완료: ${filename}`)
      return { ok: true, message: refine ? '추가 변형을 만들어 등록했습니다.' : '변형을 만들었습니다.' }
    case 'cached':
      return { ok: true, message: '이미 변형본이 있습니다.' }
    case 'cancelled':
      return { ok: true, message: '취소했습니다. 진행 중이던 요청은 과금됐을 수 있습니다.' }
    case 'filtered':
      return refine
        ? { ok: false, message: `추가 변형이 안전 필터에 막혔습니다. 기존 변형본은 그대로입니다. (${r.reason})` }
        : { ok: false, message: `안전 필터에 막혀 사진 게시를 보류합니다. (${r.reason})` }
    case 'skipped':
      return { ok: false, message: r.reason }
    case 'failed':
      return { ok: false, message: `변형 실패: ${r.reason}` }
  }
}

/* ── 잡 경로 ──────────────────────────────────────────────── */

/**
 * 자동 변형(11~15분마다 1장). 검사를 통과한 사진 중 변형본이 없고, 실패 한도를 넘지 않았고,
 * 대기열에 없는 가장 오래된 것을 하나 넣는다. 사람이 넣은 작업과 같은 대기열을 쓰므로
 * 같은 사진을 두 곳에서 동시에 만드는 일이 없다.
 *
 * @returns 넣은 사진의 파일명. 넣을 게 없으면 null
 */
export async function enqueueNextAutoVariation(): Promise<string | null> {
  recoverStuckVariations()
  const candidates = getDb()
    .prepare(
      `SELECT * FROM media_assets
        WHERE status IN ('inbox','reserved') AND deleted_at IS NULL AND set_aside_at IS NULL AND variation_token IS NULL
          AND ${USABLE_SCREEN_SQL} AND kind='image' AND variation_attempts < ?
        ORDER BY id`,
    )
    .all(MAX_VARIATION_ATTEMPTS) as MediaAssetRow[]

  for (const asset of candidates) {
    if (isVariationQueued(asset.id)) continue
    // 페르소나 얼굴로 다시 만들 사진은 기존 변형본이 있어도 새로 만든다 (기존 것은 결과 줄에 남는다)
    const remake = Boolean(asset.persona_remake)
    if (!remake && await variationPath(asset.path)) continue
    const r = enqueueVariation(asset.id, remake ? { force: true } : undefined)
    if (!r.ok) {
      logWarn('media', `자동 변형을 넣지 못했습니다: ${asset.filename} — ${r.message}`)
      continue
    }
    return asset.filename
  }
  return null
}
