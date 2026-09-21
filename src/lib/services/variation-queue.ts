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
import {
  MAX_VARIATION_ATTEMPTS,
  ensureVariation,
  variationPath,
  type MediaAssetRow,
  type VariationOutcome,
} from '@/lib/services/media-manager'
import { USABLE_SCREEN_SQL } from '@/lib/services/media-screener'
import { assetMutationBlocked, invalidateMediaPost } from '@/lib/services/media-bindings'
import { recoverStuckVariations } from '@/lib/services/media-variants'

/** 동시에 돌리는 변형 수. Azure 기본 쿼터(분당 5장)와 1장당 ~2분을 곱하면 여유가 있다. */
export const VARIATION_CONCURRENCY = 5

type Job = {
  assetId: number
  filename: string
  state: 'queued' | 'running'
  /** 사람이 눌렀으면 실패 한도를 무시한다. 잡이 넣은 것은 한도를 지킨다 */
  force: boolean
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
export function enqueueVariation(assetId: number, opts: { force?: boolean } = {}): EnqueueResult {
  recoverStuckVariations(assetId)
  const s = state()
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }
  if (asset.deleted_at || asset.status === 'used') return { ok: false, message: '보관했거나 이미 사용한 사진은 변형하지 않습니다.' }
  if (asset.kind !== 'image') return { ok: false, message: '비디오는 변형하지 않습니다.' }

  if (!s.jobs.has(assetId)) {
    s.jobs.set(assetId, {
      assetId,
      filename: asset.filename,
      state: 'queued',
      force: opts.force ?? false,
      queuedAt: Date.now(),
      startedAt: null,
      controller: new AbortController(),
    })
  }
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

    const r = await ensureVariation(asset, { force: job.force, signal: job.controller.signal })

    // Registered variants are immutable history. Never unlink them from queue completion.
    if ((r.status === 'created' || r.status === 'cached') && !job.controller.signal.aborted) {
      attachToPendingPosts(job.assetId, r.path)
    }
    remember({ assetId: job.assetId, ...describe(r, job.filename) })
  } catch (e) {
    logError('media', `변형 작업 예외: ${job.filename}`, { error: e })
    remember({ assetId: job.assetId, ok: false, message: '변형 중 예외가 났습니다. 로그를 확인하세요.' })
  } finally {
    s.jobs.delete(job.assetId)
    pump()
  }
}

/**
 * 이 사진이 **아직 올라가지 않은** 글에 원본으로 붙어 있으면 변형본으로 바꿔 준다.
 *
 * attachToPost 는 붙이는 시점의 변형본만 본다. 글 생성 직후에 변형을 넣으면 승인 전에
 * 만들어지는데, 그때 post_media 를 고쳐 주지 않으면 승인 큐에 "원본 그대로 올라갑니다" 가
 * 그대로 남고 실제로도 원본이 올라간다. 게시된 글은 기록이라 건드리지 않는다.
 */
function attachToPendingPosts(assetId: number, generatedPath: string): void {
  const db = getDb()
  db.transaction(() => {
    if (assetMutationBlocked(assetId)) return
    const variant = db.prepare(`SELECT v.* FROM media_variants v JOIN media_assets a ON a.active_variant_id=v.id
      WHERE a.id=? AND a.deleted_at IS NULL AND v.asset_id=a.id AND v.path=? AND v.source_sha256=a.source_sha256`)
      .get(assetId, generatedPath) as { id: number; source_sha256: string; sha256: string; path: string } | undefined
    if (!variant) return
    const targets = db.prepare(`SELECT DISTINCT p.id FROM posts p JOIN post_media m ON m.post_id=p.id
      WHERE m.asset_id=? AND m.kind='image' AND m.variant_id IS NULL
      AND p.status IN ('draft','pending','approved','failed')`).all(assetId) as { id: number }[]
    for (const target of targets) {
      if (!invalidateMediaPost(target.id, '최종 사진이 준비됐습니다. 본문과 사진을 함께 확인하고 다시 승인하세요.')) continue
      db.prepare(`UPDATE post_media SET variant_id=?, generated_path=?, source_sha256=?, media_sha256=?,
        alt_text=NULL, r2_key=NULL, r2_url=NULL WHERE post_id=? AND asset_id=? AND variant_id IS NULL`)
        .run(variant.id, variant.path, variant.source_sha256, variant.sha256, target.id, assetId)
    }
  }).immediate()
}

function describe(r: VariationOutcome, filename: string): { ok: boolean; message: string } {
  switch (r.status) {
    case 'created':
      logInfo('media', `변형 완료: ${filename}`)
      return { ok: true, message: '변형을 만들었습니다.' }
    case 'cached':
      return { ok: true, message: '이미 변형본이 있습니다.' }
    case 'cancelled':
      return { ok: true, message: '취소했습니다. 진행 중이던 요청은 과금됐을 수 있습니다.' }
    case 'filtered':
      return { ok: false, message: `안전 필터에 막혀 사진 게시를 보류합니다. (${r.reason})` }
    case 'skipped':
      return { ok: false, message: r.reason }
    case 'failed':
      return { ok: false, message: `변형 실패: ${r.reason}` }
  }
}

/* ── 잡 경로 ──────────────────────────────────────────────── */

/**
 * 자동 변형(30분마다 1장). 검사를 통과한 사진 중 변형본이 없고, 실패 한도를 넘지 않았고,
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
        WHERE status IN ('inbox','reserved') AND deleted_at IS NULL AND variation_token IS NULL
          AND ${USABLE_SCREEN_SQL} AND kind='image' AND variation_attempts < ?
        ORDER BY id`,
    )
    .all(MAX_VARIATION_ATTEMPTS) as MediaAssetRow[]

  for (const asset of candidates) {
    if (isVariationQueued(asset.id)) continue
    if (await variationPath(asset.path)) continue
    const r = enqueueVariation(asset.id)
    if (!r.ok) {
      logWarn('media', `자동 변형을 넣지 못했습니다: ${asset.filename} — ${r.message}`)
      continue
    }
    return asset.filename
  }
  return null
}
