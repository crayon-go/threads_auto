/**
 * 스케줄러 잡 본체. cron 등록은 index.ts 가 한다.
 *
 * 이 파일이 지키려는 것
 * 1. **잡은 절대 예외를 밖으로 던지지 않아도 되게** 각자 안에서 실패를 흡수한다.
 *    (index.ts 의 래퍼가 한 번 더 잡지만, 여기서 사람이 읽을 로그를 남기는 게 목적이다.)
 * 2. **같은 날 계획을 두 번 세우지 않는다.** 슬롯과 완료 표시를 한 트랜잭션에 저장하고,
 *    부팅 계획이 실패하면 다음 본문 생성 주기에 재시도한다.
 * 3. **돈이 드는 경로를 잡 안에서만 돌린다.** 이미지 변형은 1장에 ~114초·~$0.26 이라
 *    별도 잡에서 한 번에 1장씩만 만든다. 실패한 사진을 30분마다 재시도해 돈을 태우지
 *    않도록 media_assets.note 에 표시를 남긴다(media-manager 쪽에서 처리).
 * 4. **올릴 수 없는 상태에서 생성하지 않는다.** 토큰이 없거나 Claude 키가 없으면
 *    글을 만들지 않는다 — 목업 문장이 자동 게시 모드에서 그대로 올라가면 안 된다.
 * 5. API 대기·차단은 작업 사이에 공유한다. 인증·권한 문제는 일반 성공 응답만으로 풀지 않는다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { apiPause } from '@/lib/api-block'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { isMockMode } from '@/lib/env'
import { generateNewPost } from '@/lib/services/content-generator'
import { recoverStuckGeneration } from '@/lib/services/generation-recovery'
import { planToday, PLAN_BUFFER_MINUTES } from '@/lib/scheduler/planner'
import { GENERATION_WINDOW, generationSlotTiming } from '@/lib/scheduler/generation-window'
export { planToday } from '@/lib/scheduler/planner'
import { scanInbox } from '@/lib/services/media-manager'
import { enqueueNextAutoVariation } from '@/lib/services/variation-queue'
import { countPendingScreen, screenPending } from '@/lib/services/media-screener'
import { collectMetrics } from '@/lib/services/metrics-collector'
import { dueForPublish, publishPost } from '@/lib/services/publisher'
import { getPost, type PostRow } from '@/lib/services/queue'
import { draftPendingReplies, fetchNewReplies } from '@/lib/services/reply-monitor'
import { refreshTokenNow } from '@/lib/services/token-manager'
import { getSettings, hasToken, setSetting } from '@/lib/settings'
import {
  SQL_NOW,
  formatSeoul,
  parseDbTime,
  nowIso,
  sqlTime,
  toIso,
} from '@/lib/time'

export type JobDef = {
  /** 로그·상태 표시에 쓰는 식별자 (cron task name 으로도 쓴다) */
  name: string
  label: string
  cron: string
  /** 설정 화면에 보여줄 주기 — cron 식은 운영자에게 읽히지 않는다 */
  every: string
  description: string
  run: () => Promise<void>
}

/* ── 상수 ─────────────────────────────────────────────────────
 * 예정 시각보다 미리 생성하는 이유: 승인 모드에서는 사람이 승인할 시간이 필요하고,
 * 생성 자체도 30~60초 걸린다. 예정 시각에 딱 맞춰 만들면 항상 늦게 올라간다.
 */
const GEN_LEAD_MINUTES = PLAN_BUFFER_MINUTES
/** 예정 시각을 이만큼 넘긴 슬롯은 포기한다 — 계획과 다른 시간대에 올리는 건 의미가 없다 */
const SLOT_STALE_MINUTES = GENERATION_WINDOW.staleMinutes
/** 한 주기에 생성할 슬롯 수 — 1개에 30~60초라 주기(5분)를 넘기지 않게 제한한다 */
const MAX_GEN_PER_CYCLE = 2
/** 생성 실패 재시도 한도. posts.attempt_count 를 같이 쓴다 */
const MAX_GEN_ATTEMPTS = GENERATION_WINDOW.maxAttempts
/** 한 주기에 게시를 시도할 최대 개수 (1건에 30초~5분) */
const MAX_PUBLISH_PER_CYCLE = 3
/** 'publishing' 에 이만큼 머물러 있으면 프로세스가 중단된 것으로 본다 */
const STUCK_PUBLISH_MINUTES = 30
/**
 * 한 주기에 만들 답글 초안 수.
 * 답글 20개가 한꺼번에 들어와도 승인 큐가 초안으로 뒤덮이지 않게 제한한다 —
 * 사람이 검토를 포기하면 자동 초안은 전부 무용지물이 된다.
 */
const MAX_REPLY_DRAFTS_PER_CYCLE = 3

/* ── 2. content-generator ─────────────────────────────────── */

/** 채울 수 없게 된 슬롯을 닫는다 (승인 큐에서 사라지고 이력에는 사유가 남는다) */
function dropSlot(slot: PostRow, reason: string): void {
  const changed = getDb()
    .prepare(
      `UPDATE posts SET status='rejected', error=?, content_revision=content_revision+1, updated_at=${SQL_NOW}
        WHERE id=? AND type='post' AND status='draft' AND text='' AND generation_token IS NULL
          AND publication_uncertain=0 AND threads_container_id IS NULL AND content_revision=? AND scheduled_at IS ?
          AND NOT EXISTS (SELECT 1 FROM post_media WHERE post_id=posts.id)`,
    )
    .run(reason, slot.id, slot.content_revision, slot.scheduled_at)
  if (changed.changes !== 1) return
  logWarn('scheduler', `예약 슬롯 #${slot.id} 을 닫았습니다: ${reason}`, {
    scheduledAt: slot.scheduled_at,
  })
}

/**
 * 예정 시각이 다가온 빈 슬롯의 본문을 생성한다 (5분마다).
 *
 * 상태는 `generateNewPost` 가 설정을 보고 정한다 — 자동 게시 모드면 `approved`,
 * 승인 모드면 `pending`. 실패한 슬롯은 `attempt_count` 로 3회까지만 재시도한다.
 */
export async function generateDueSlots(): Promise<void> {
  recoverStuckGeneration()
  // A failed boot plan must be retried today, not only at tomorrow's 00:05 tick.
  await planToday()
  const nowMs = Date.now()
  const cutoff = new Date(nowMs + GEN_LEAD_MINUTES * 60_000).toISOString()
  const slots = getDb()
    .prepare(
      `SELECT * FROM posts
        WHERE type='post' AND status='draft' AND text=''
          AND generation_token IS NULL AND publication_uncertain=0
          AND threads_container_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM post_media WHERE post_id=posts.id)
          AND scheduled_at IS NOT NULL AND (${sqlTime('scheduled_at')} IS NULL OR ${sqlTime('scheduled_at')} <= julianday(?))
          AND attempt_count < ?
        ORDER BY ${sqlTime('scheduled_at')},id
        LIMIT ?`,
    )
    .all(cutoff, MAX_GEN_ATTEMPTS, MAX_GEN_PER_CYCLE) as PostRow[]
  if (slots.length === 0) return

  // 예정 시각을 한참 넘긴 슬롯은 지금 채워도 의미가 없다 (맥이 자고 있었던 경우 등)
  const fresh = slots.filter((s) => {
    const timing = generationSlotTiming(s.scheduled_at, nowMs)
    if (timing === 'ready') return true
    if (timing !== 'future') dropSlot(s, timing === 'invalid' ? '예약 시각이 올바르지 않아 생성하지 않습니다.' : `예정 시각이 ${SLOT_STALE_MINUTES}분 넘게 지나 건너뜁니다.`)
    return false
  })
  if (fresh.length === 0) return

  // 목업 문장이 자동 게시 모드에서 그대로 올라가는 것을 막는다
  if (!isClaudeConfigured()) {
    logWarn(
      'scheduler',
      `Claude 키가 없어 예약 슬롯 ${fresh.length}개의 본문 생성을 건너뜁니다`,
    )
    return
  }
  if (!hasToken() && !isMockMode()) {
    logWarn(
      'scheduler',
      `Threads 토큰이 없어 예약 슬롯 ${fresh.length}개의 본문 생성을 건너뜁니다 — 설정에서 토큰을 등록하세요`,
    )
    return
  }
  // 차단이 며칠 이어질 수 있다. 그동안 만들어 둔 글은 올라가지도 못하면서 Claude 비용만
  // 쓰고, 승인 큐에 철 지난 글이 쌓인다. (이 검사는 실제로 만들 슬롯이 있을 때만 지나므로
  // 5분마다 같은 로그가 쌓이지는 않는다.)
  if (apiPause('publish')) {
    logWarn(
      'scheduler',
      `Meta API 차단 중이라 예약 슬롯 ${fresh.length}개의 본문 생성을 건너뜁니다 — 차단이 풀린 뒤 다시 생성됩니다`,
    )
    return
  }

  for (const slot of fresh) {
    if (!isClaudeConfigured() || (!hasToken() && !isMockMode()) || apiPause('publish')) break
    const current = getPost(slot.id)
    if (!current || current.content_revision !== slot.content_revision || current.scheduled_at !== slot.scheduled_at ||
        current.status !== 'draft' || current.type !== 'post' || current.text || current.generation_token ||
        current.publication_uncertain || current.threads_container_id || current.attempt_count >= MAX_GEN_ATTEMPTS) continue
    const timing = generationSlotTiming(current.scheduled_at)
    if (timing !== 'ready') {
      if (timing !== 'future') dropSlot(current, timing === 'invalid' ? '예약 시각이 올바르지 않아 생성하지 않습니다.' : `예정 시각이 ${SLOT_STALE_MINUTES}분 넘게 지나 건너뜁니다.`)
      continue
    }
    const result = await generateNewPost({ media: 'auto', slotPostId: slot.id,
      schedulerSlot: { revision: slot.content_revision, scheduledAt: slot.scheduled_at } })

    if (result.ok || result.skipped) continue
    // The generator persisted a pending inspection row before releasing its lease.
    if (result.outcome === 'unknown' || result.outcome === 'invalid_output') {
      logWarn('scheduler', `예약 슬롯 #${slot.id} 본문 생성을 수동 확인 대기로 중단했습니다: ${result.error}`)
      continue
    }

    const attempts = slot.attempt_count + 1
    const giveUp = attempts >= MAX_GEN_ATTEMPTS
    getDb()
      .prepare(
        `UPDATE posts SET attempt_count=?, error=?, status=?, updated_at=${SQL_NOW}
          WHERE id=? AND status='draft' AND generation_token IS NULL AND publication_uncertain=0
            AND content_revision=?`,
      )
      .run(attempts, result.error, giveUp ? 'rejected' : 'draft', slot.id, slot.content_revision + 1)

    if (giveUp) {
      logError(
        'scheduler',
        `예약 슬롯 #${slot.id} 본문 생성을 ${attempts}회 실패해 포기합니다: ${result.error}`,
      )
    } else {
      logWarn(
        'scheduler',
        `예약 슬롯 #${slot.id} 본문 생성 실패 (${attempts}/${MAX_GEN_ATTEMPTS}) — 다음 주기에 다시 시도합니다: ${result.error}`,
      )
    }
  }
}

/* ── 3. publisher ─────────────────────────────────────────── */

/**
 * 프로세스가 게시 도중에 죽으면 글이 `publishing` 에 영구히 갇힌다.
 * 부팅 직후와 매 게시 주기에 훑어서 사람이 볼 수 있게 `failed` 로 내린다.
 *
 * **자동으로 재시도하지 않는다**: publish 호출 직후에 죽었다면 Threads 에는 이미
 * 올라갔을 수 있고, 그 상태에서 재시도하면 같은 글이 두 번 올라갈 위험이 있다.
 * 일반 승인 버튼으로 이 보호를 풀 수 없도록 게시 결과 불명 표시도 남긴다.
 */
export function recoverStuckPublishing(olderThanMinutes = STUCK_PUBLISH_MINUTES): number {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000).toISOString()
  const rows = getDb()
    .prepare(`SELECT id FROM posts WHERE status='publishing' AND (${sqlTime('updated_at')} IS NULL OR ${sqlTime('updated_at')} <= julianday(?))`)
    .all(cutoff) as { id: number }[]
  if (rows.length === 0) return 0

  const stmt = getDb().prepare(
    `UPDATE posts SET status='failed', publication_uncertain=1, error=?, updated_at=${SQL_NOW}
      WHERE id=? AND status='publishing' AND (${sqlTime('updated_at')} IS NULL OR ${sqlTime('updated_at')} <= julianday(?))`,
  )
  const reason =
    '게시 작업이 오래 완료되지 않아 재시도를 중단했습니다. Threads에서 실제 게시 여부 확인이 필요합니다.'
  let changed = 0
  for (const r of rows) changed += stmt.run(reason, r.id, cutoff).changes

  logError('scheduler', `게시 중 멈춘 글 ${rows.length}건을 실패로 내렸습니다`, {
    postIds: rows.map((r) => r.id),
  })
  return changed
}

/**
 * 게시 대기 중인 글을 올린다 (2분마다, noOverlap).
 *
 * 시간·상한·간격은 수동 경로와 동일하게 publisher가 실제 전송 직전에 확인한다.
 * 준비되지 않은 글도 확인 순서를 기록하여 뒤의 정상 글을 계속 막지 않게 한다.
 */
export async function publishDue(): Promise<void> {
  recoverStuckPublishing()

  if (!hasToken() && !isMockMode()) return
  if (apiPause('publish')) return

  const due = dueForPublish(new Date().toISOString(), MAX_PUBLISH_PER_CYCLE)
  if (due.length === 0) return

  for (const post of due) {
    if (apiPause('publish')) break
    // A deferred row rotates behind unchecked rows instead of monopolizing every tick.
    try {
      getDb().prepare("UPDATE posts SET publish_checked_at=? WHERE id=? AND status='approved' AND content_revision=?")
        .run(nowIso(), post.id, post.content_revision)
      await publishPost(post.id, post.content_revision)
    } catch (error) {
      // Do not reset the row: it may already carry an uncertain remote publication.
      logError('scheduler', `게시물 #${post.id} 처리 중 오류`, { error })
    }
  }
}

/* ── 4. media-scanner ─────────────────────────────────────── */

/** media/inbox 를 훑어 새 파일을 대장에 등록한다 (Finder 로 넣어도 반영되게) */
export async function scanMedia(): Promise<void> {
  await scanInbox()
}

/* ── 4-1. media-screener ──────────────────────────────────── */

/**
 * 검사하지 않은 사진을 하루 한 번 훑는다 (03:40).
 *
 * 왜 하루 한 번인가: 비전 호출이라 장당 몇 초씩 들고, 사람이 파일을 넣는 것도 하루 단위다.
 * 새벽에 몰아 처리하면 낮에 게시할 사진은 이미 통과 상태가 되어 있다. 급하면 미디어 화면의
 * '전체 검사' 로 지금 돌릴 수 있다.
 *
 * 한 회차 60장으로 자르는 이유: 잡 하나가 30분 넘게 붙잡고 있으면 겹침 방지 락에 걸려
 * 다음 잡들이 밀린다. 남은 장수는 로그에 남고 다음 날 이어서 처리된다.
 */
export async function screenMedia(): Promise<void> {
  const settings = getSettings()
  if (!settings.media_screen_enabled) return
  if (!isClaudeConfigured()) return
  if (countPendingScreen() === 0) return

  await screenPending(60)
}

/* ── 5. variation-maker ───────────────────────────────────── */

/**
 * 사진 변형본을 미리 만든다 (30분마다 1장).
 *
 * 1장에 ~114초·~$0.26 이라 게시 경로에서는 절대 부르지 않는다. 여기서 만들어 둔
 * 결과를 본문 생성기가 첨부한다. 변형본이 아직 없으면 사진 게시를 보류한다.
 *
 * 직접 만들지 않고 변형 대기열에 넣는다 — 화면에서 사람이 누른 것과 같은 줄에 서서
 * 동시 실행 상한(5장)을 함께 지키고, 같은 사진을 두 곳에서 만들지 않는다.
 * 잡 자체는 바로 끝나므로 2분짜리 실행이 잡 락을 물고 있지 않는다.
 */
export async function makeVariations(): Promise<void> {
  const settings = getSettings()
  if (!settings.image_variation_enabled || !isAzureImageConfigured()) return

  const filename = await enqueueNextAutoVariation()
  if (filename) logInfo('scheduler', `사진 변형 대기열에 넣었습니다: ${filename}`)
}

/* ── 6. token-refresher ───────────────────────────────────── */

/**
 * 만료가 가까우면 토큰을 갱신한다 (매일 09:00).
 * 60일간 갱신하지 않으면 영구 만료라 실패는 refreshTokenNow 가 error 로 남긴다.
 */
export async function refreshTokenIfNeeded(): Promise<void> {
  if (!hasToken()) return
  // 차단 중에는 refresh_access_token 자체가 같은 오류로 막힌다 (실측 확인). 호출하면
  // "토큰 갱신 실패" 라는 오해를 부르는 error 로그만 쌓인다.
  const pause = apiPause('profile')
  if (pause && (pause.reason === 'rate_limit' || !getSettings().token_refresh_candidate)) {
    logWarn('scheduler', 'API 요청 중단 상태라 자동 토큰 갱신을 건너뜁니다')
    return
  }
  const result = await refreshTokenNow(false)
  if (result.ok) {
    logInfo('scheduler', `토큰을 갱신했습니다 — 만료 ${formatSeoul(result.expiresAt)}`)
  }
  // ok:false 는 "아직 갱신할 필요 없음" 이 대부분이고, 실제 실패는 이미 기록돼 있다
}

/* ── 7. reply-monitor ─────────────────────────────────────── */

/**
 * 받은 답글을 확인하고 답글 초안을 만든다.
 *
 * **주기를 코드가 직접 판정한다.** cron 표현식은 스케줄러 등록 시점에 고정되는데
 * `reply_check_interval_min` 은 설정 화면에서 언제든 바뀐다. 그래서 잡은 10분마다
 * 깨어나 마지막 확인 시각을 보고 "아직 이르면 그냥 돌아간다". 설정을 바꾸려고
 * 서버를 재시작해야 하는 상황을 만들지 않기 위한 선택이다.
 */
export async function checkReplies(): Promise<void> {
  const settings = getSettings()
  if (!hasToken() && !isMockMode()) return
  if (apiPause('replies')) return

  const intervalMs = Math.max(5, settings.reply_check_interval_min) * 60_000
  const last = parseDbTime(settings.last_reply_check_at)
  if (last && Date.now() - last.getTime() < intervalMs) return

  // 확인했다는 사실을 먼저 남긴다 — 중간에 실패해도 다음 주기까지 쉬게 해서
  // API 오류가 반복되는 동안 10분마다 같은 실패를 되풀이하지 않는다.
  setSetting('last_reply_check_at', toIso(new Date()))

  const fetched = await fetchNewReplies()
  if (apiPause('replies') || fetched.errors.length) return

  // 초안 생성은 Claude 키가 있을 때만. 목업 답글이 자동 모드에서 나가면 안 된다.
  if (!isClaudeConfigured()) {
    logWarn('scheduler', 'Claude 키가 없어 미처리 댓글의 답글 생성을 건너뜁니다')
    return
  }
  const drafts = await draftPendingReplies(MAX_REPLY_DRAFTS_PER_CYCLE)
  const ok = drafts.filter((d) => d.ok).length
  if (ok > 0) logInfo('scheduler', `답글 초안 ${ok}건을 만들었습니다`)
}

/* ── 9. metrics-collector ─────────────────────────────────── */

/**
 * 계정·게시물 인사이트 스냅샷을 남긴다 (6시간마다).
 *
 * 인사이트 API 는 누적값만 주므로 증감은 스냅샷 간 차이로 계산한다 → 수집이 끊기면
 * 그 구간의 성장 폭을 영구히 알 수 없다. 그래서 실패해도 잡을 멈추지 않고 다음 주기에
 * 다시 시도하며, 여기서 별도 로그를 남기지 않는다 (collectMetrics 가 이미 남긴다).
 */
export async function collectMetricsJob(): Promise<void> {
  if (!hasToken() && !isMockMode()) return
  await collectMetrics()
}

/* ── 잡 목록 ──────────────────────────────────────────────── */

/** cron 표현식은 모두 Asia/Seoul 기준으로 해석된다 (index.ts 에서 timezone 지정). */
export const JOBS: JobDef[] = [
  {
    name: 'daily-planner',
    label: '하루 계획',
    cron: '5 0 * * *',
    every: '매일 00:05',
    description: '그날 올릴 개수와 시각을 추첨해 예약 슬롯을 만든다',
    run: planToday,
  },
  {
    name: 'content-generator',
    label: '본문 생성',
    cron: '*/5 * * * *',
    every: '5분마다',
    description: `예정 ${GEN_LEAD_MINUTES}분 전에 빈 슬롯의 본문과 첨부를 만든다`,
    run: generateDueSlots,
  },
  {
    name: 'publisher',
    label: '게시',
    cron: '*/2 * * * *',
    every: '2분마다',
    description: '승인된 글을 예정 시각에 올린다 (최소 간격 준수)',
    run: publishDue,
  },
  {
    name: 'media-scanner',
    label: '미디어 스캔',
    cron: '*/10 * * * *',
    every: '10분마다',
    description: 'media/inbox 의 새 파일을 대장에 등록한다',
    run: scanMedia,
  },
  {
    name: 'media-screener',
    label: '사진 검사',
    // 새벽에 몰아서 — 낮에 게시할 사진은 이미 판정이 끝나 있어야 한다
    cron: '40 3 * * *',
    every: '매일 03:40',
    description: '새 사진의 검사 상태를 통과·격리로 기록한다 (파일은 옮기지 않음)',
    run: screenMedia,
  },
  {
    name: 'variation-maker',
    label: '사진 변형',
    cron: '*/30 * * * *',
    every: '30분마다',
    description: '게시에 쓸 변형본을 한 번에 1장씩 변형 대기열에 넣는다',
    run: makeVariations,
  },
  {
    name: 'token-refresher',
    label: '토큰 갱신',
    cron: '0 9 * * *',
    every: '매일 09:00',
    description: '만료 7일 이내면 액세스 토큰을 갱신한다',
    run: refreshTokenIfNeeded,
  },
  {
    name: 'reply-monitor',
    label: '답글 확인',
    // 10분마다 깨어나되 실제 실행 여부는 reply_check_interval_min 설정을 보고 잡이 정한다
    cron: '*/10 * * * *',
    every: '설정 주기마다 (기본 60분)',
    description: '댓글을 확인하고 필요한 답글 초안을 만든다. 불필요한 응답은 생략한다',
    run: checkReplies,
  },
  {
    name: 'metrics-collector',
    label: '지표 수집',
    // 정시를 피해 10분 지연 — 다른 정시 잡과 겹쳐 API 호출이 몰리지 않게
    cron: '10 */6 * * *',
    every: '6시간마다 (00:10, 06:10, 12:10, 18:10)',
    description: '팔로워·조회수 스냅샷과 최근 게시물 성과를 기록한다',
    run: collectMetricsJob,
  },
]
