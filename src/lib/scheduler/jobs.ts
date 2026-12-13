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
import { feedDailyMax } from '@/lib/feed-cap'
import { apiPause } from '@/lib/api-block'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { isMockMode, isPostAutomationEnabled } from '@/lib/env'
import { generateNewPost } from '@/lib/services/content-generator'
import { ensureCoupangLinks, ensureRelatedLinks, fillCoupangSlot } from '@/lib/coupang/posts'
import { recoverStuckGeneration } from '@/lib/services/generation-recovery'
import { planToday, PLAN_BUFFER_MINUTES } from '@/lib/scheduler/planner'
import { GENERATION_WINDOW, generationSlotTiming } from '@/lib/scheduler/generation-window'
import { screenMinute } from '@/lib/scheduler/screen-schedule'
export { nextScreenRun } from '@/lib/scheduler/screen-schedule'
export { planToday } from '@/lib/scheduler/planner'
import { runScan } from '@/lib/services/inbox-scan'
import { enqueueNextAutoVariation, variationProgress } from '@/lib/services/variation-queue'
import { gapMinutes, nextVariationGapMs } from '@/lib/scheduler/variation-schedule'
import { countPendingScreen, screenDaily, type ScreenRunResult } from '@/lib/services/media-screener'
import { collectMetricsIfDue } from '@/lib/services/metrics-autorun'
import { dueForPublish, publishPost } from '@/lib/services/publisher'
import { kickPublishQueue, msUntilActiveHours, requestPublish } from '@/lib/services/background-work'
import { refreshOvernightReplies, todayOpenedAt } from '@/lib/services/reply-freshness'
import { publicationGate, staleState } from '@/lib/services/publication-policy'
import { autoRefreshable, refreshStaleAutoPosts } from '@/lib/services/stale-refresh'
import { getPost, type PostRow } from '@/lib/services/queue'
import { draftPendingReplies, fetchNewReplies } from '@/lib/services/reply-monitor'
import { AUTO_DRAFT_SAFETY_CAP, effectiveReplyIntervalMin, replyAutomation } from '@/lib/reply-settings'
import { refreshTokenIfNeeded } from '@/lib/services/token-autorefresh'
import { getSettings, hasToken, setSetting } from '@/lib/settings'
import {
  SQL_NOW,
  parseDbTime,
  nowIso,
  seoulDateKey,
  seoulParts,
  seoulToUtc,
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
  /** 설정 화면에서 한 문장으로 보여 줄 역할 */
  description: string
  /** 설정 화면에서 묶어 보여 줄 역할 그룹 */
  group: JobGroup
  /** 어느 스위치가 켜져 있어야 도는지 — posts: 게시글 자동화, replies: 댓글 자동화, any: 둘 중 하나 */
  needs: 'posts' | 'replies' | 'any' | 'screen'
  /** 초 단위로 깨어나 실행 시각을 스스로 판정하는 잡 — 깨우는 시각을 흩뜨리지 않는다 */
  exact?: boolean
  run: () => Promise<void>
}

/** 글 게시 흐름 · 사진 준비 흐름 · 댓글·성과 수집 · 계정 유지 */
export type JobGroup = 'posting' | 'media' | 'engagement' | 'account'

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
/** 쿠팡글을 다시 골라 볼 수 있는 마지막 시각 (예정 시각 몇 분 전). 이때도 못 고르면 일반글로 채운다 */
const COUPANG_LAST_CHANCE_MINUTES = 10
/* ── 2. content-generator ─────────────────────────────────── */

/**
 * 이 슬롯을 쓰면 그날 본글 상한을 넘는가. 올린 글 + 승인돼 올라갈 글을 센다 (이 슬롯은 빼고).
 * @returns 넘으면 사유, 아니면 null
 */
export function dailyCapReached(slot: Pick<PostRow, 'id' | 'scheduled_at'>): string | null {
  // 일상글 최대 + 쿠팡글 하루 몫 (2026-12-13 대개편 — 둘을 따로 센다)
  const max = feedDailyMax(getSettings())
  const at = parseDbTime(slot.scheduled_at) ?? new Date()
  const day = seoulDateKey(at)
  const start = toIso(seoulToUtc(day, 0, 0))
  const end = toIso(seoulToUtc(day, 24, 0))
  const { n } = getDb().prepare(`SELECT COUNT(*) AS n FROM posts WHERE id<>@id AND type='post'
      AND (status='published' AND ${sqlTime('published_at')} >= julianday(@start) AND ${sqlTime('published_at')} < julianday(@end)
        OR status IN ('approved','publishing') AND (scheduled_at IS NULL OR ${sqlTime('scheduled_at')} < julianday(@end)))`)
    .get({ id: slot.id, start, end }) as { n: number }
  return n >= max ? `오늘 본글 상한(${max}개)을 이미 채워 이 자리는 쓰지 않습니다.` : null
}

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
    // 하루 상한을 이미 채웠으면 쓰지 않는다 — 써 봐야 못 올리고, 다음 날로 넘어가 그날 자리를 또 밀어낸다
    // (2026-11-12 #546: 상한을 5→4 로 낮춘 날 다섯째 글을 쓰고 밤새 묶였다)
    const cap = dailyCapReached(current)
    if (cap) { dropSlot(current, cap); continue }
    // 쿠팡글 자리면 상품을 골라 쓴다. 쿠팡에 들어가지 못하면 그 자리는 일반글로 돌아와 아래에서 채운다.
    // 아직 시간이 있으면 쿠팡 자리를 지키고 다음 주기에 다시 고른다 (fillCoupangSlot 의 lastChance)
    let target = current
    if (current.kind === 'coupang') {
      const lastChance = (parseDbTime(current.scheduled_at)?.getTime() ?? 0) - Date.now() <= COUPANG_LAST_CHANCE_MINUTES * 60_000
      const coupang = await fillCoupangSlot(current, { lastChance })
      if (coupang.ok || coupang.retry) continue
      const again = getPost(slot.id)
      if (!again || again.kind || again.text || again.status !== 'draft' || again.generation_token) continue
      target = again
    }
    // 기내 TMI 시리즈는 글만 올린다 — 이상한 댓글은 승무복 인물 사진 글에 몰렸다 (cabin-series.ts).
    // 스하리 글은 2개 중 1개, 번갈아 승무원 유니폼 사진을 붙인다 (2026-11-27 사용자, shari-series.ts SHARI_UNIFORM_TURN)
    const media = target.kind === 'cabin' ? 'none' : target.kind === 'shari' ? 'uniform' : 'auto'
    const result = await generateNewPost({ media, slotPostId: target.id,
      schedulerSlot: { revision: target.content_revision, scheduledAt: target.scheduled_at } })

    if (result.ok || result.skipped) continue
    // The generator persisted a pending inspection row before releasing its lease.
    if (result.outcome === 'unknown' || result.outcome === 'invalid_output') {
      logWarn('scheduler', `예약 슬롯 #${slot.id} 본문 생성을 수동 확인 대기로 중단했습니다: ${result.error}`)
      continue
    }

    const attempts = target.attempt_count + 1
    const giveUp = attempts >= MAX_GEN_ATTEMPTS
    getDb()
      .prepare(
        `UPDATE posts SET attempt_count=?, error=?, status=?, updated_at=${SQL_NOW}
          WHERE id=? AND status='draft' AND generation_token IS NULL AND publication_uncertain=0
            AND content_revision=?`,
      )
      .run(attempts, result.error, giveUp ? 'rejected' : 'draft', slot.id, target.content_revision + 1)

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
 *
 * 승인된 답글은 여기서 바로 올리지 않고 게시 대기열에 넣는다. 대기열만 답글 사이 간격(설정, 기본 1~3분)을
 * 지킨다 — 예전에는 승인만 한 답글이 이 잡에서 2분마다 3개씩 간격 없이 나갔다. 연달아 올린 답글 때문에
 * 계정이 일시정지된 적이 있다 (background-work 참고).
 * 대기열은 사람이 누른 게시로 보고 게시 시간대·신선도 검사를 건너뛰므로, 지금 자동 게시 조건을 통과하는
 * 답글만 넣는다. 통과하지 못하는 답글은 아래의 기존 경로가 보류·검토로 돌린다.
 */
export async function publishDue(): Promise<void> {
  recoverStuckPublishing()

  if (!hasToken() && !isMockMode()) return
  if (apiPause('publish')) return

  const now = new Date()
  // 게시글 자동화가 꺼져 있으면 승인된 답글만 올린다 (댓글 자동화만 켠 경우)
  const postsOn = isPostAutomationEnabled()
  // 승인된 답글은 게시 가능 시간 밖이어도 대기열에 넣는다 (자동 표시) — 대기열이 종료 시각에 멈췄다가 다음 날 시작 시각에
  // 순서대로 이어서 올린다 (2026-11-10 사용자). 예전에는 밤에 만든 답글이 대기열에 못 들어가, 아침에 '2시간 지난 글' 로
  // 승인 대기에 떨어졌다. 기다리기만 하면 되는 사유(시간대·다른 게시 중)만 넣고, 검토가 필요한 사유는 아래 경로가 처리한다.
  const toQueue = dueForPublish(now.toISOString(), 50).filter((post) => {
    if (post.type !== 'reply') return false
    const gate = publicationGate(post, now)
    return !gate || gate.kind === 'wait'
  })
  const queued = new Set(toQueue.map((post) => post.id))
  // 자동 게시 모드에서 날짜를 넘긴 AI 본글은 승인 대기로 내리지 않는다 — 아래 refreshStaleAutoPosts 가 다시 써서 올린다.
  // 건너뛴 글도 확인 시각을 남겨 뒤로 돌린다 — 앞자리를 차지해 다른 글을 막지 않게.
  const stale = (post: PostRow) => postsOn && autoRefreshable(post) && staleState(post, now) !== null
  const due = dueForPublish(now.toISOString(), MAX_PUBLISH_PER_CYCLE + queued.size + (postsOn ? 0 : 50))
    .filter((post) => !queued.has(post.id) && (postsOn || post.type === 'reply'))
    .filter((post) => {
      if (!stale(post)) return true
      getDb().prepare("UPDATE posts SET publish_checked_at=? WHERE id=? AND status='approved' AND content_revision=?")
        .run(nowIso(), post.id, post.content_revision)
      return false
    })
    .slice(0, MAX_PUBLISH_PER_CYCLE)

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
  if (postsOn && !apiPause('publish')) {
    await refreshStaleAutoPosts(now).catch((error) => logError('scheduler', '날짜를 넘긴 글을 다시 쓰지 못했습니다', { error }))
  }
  // 이 잡의 게시가 끝난 뒤에 넣는다 — 겹치면 대기열이 '다른 게시 진행 중' 으로 답글을 빼 버린다.
  // 그래도 빠진 답글은 승인 상태라 다음 주기에 다시 들어간다.
  // 자동으로 넣는다고 표시한다 — 게시 가능 시간이 끝나면 대기열이 멈췄다가 아침에 이어서 올린다
  for (const reply of toQueue) requestPublish(reply.id, reply.content_revision, { auto: true })
  // 밤새 쌓인 자동 답글 — 시작 시각이 되면 대기열을 깨운다 (서버가 밤사이 다시 켜져 타이머를 잃었어도)
  kickPublishQueue()
  // 올라간 쿠팡글에 링크 이어쓰기가 빠졌으면 (게시 직후 처리가 끊긴 경우) 여기서 챙긴다
  await ensureCoupangLinks().catch((error) => logError('coupang', '링크 이어쓰기를 만들지 못했습니다', { error }))
  // 잘 읽히는 일반글 밑에 관련 쿠팡 링크 (2026-12-03, 하루 1개까지) — 게시 자동화가 켜져 있고 API 중단이 아닐 때만
  if (postsOn && !apiPause('publish')) {
    await ensureRelatedLinks().catch((error) => logError('coupang', '관련 쿠팡 링크를 달지 못했습니다', { error }))
  }
}

/* ── 4. media-scanner ─────────────────────────────────────── */

/** media/inbox 를 훑어 새 파일을 대장에 등록한다 (Finder 로 넣어도 반영되게) */
export async function scanMedia(): Promise<void> {
  // 화면의 스캔 버튼과 같은 실행을 쓴다 — 둘이 겹쳐 같은 파일을 동시에 등록하지 않게
  await runScan()
}

/* ── 4-1. media-screener ──────────────────────────────────── */

/**
 * 검사하지 않은 사진을 하루 한 번 훑는다 (03:40).
 *
 * 왜 하루 한 번인가: 비전 호출이라 장당 몇 초씩 들고, 사람이 파일을 넣는 것도 하루 단위다.
 * 새벽에 몰아 처리하면 낮에 게시할 사진은 이미 통과 상태가 되어 있다. 급하면 미디어 화면의
 * '전체 검사' 로 지금 돌릴 수 있다.
 *
 * 한 회차 200장으로 자르는 이유: 잡 하나가 30분 넘게 붙잡고 있으면 겹침 방지 락에 걸려
 * 다음 잡들이 밀린다. 실측 22장 73초라 200장은 11분 안팎이다. 남은 장수는 로그에 남고
 * 다음 날 이어서 처리된다.
 */
export async function screenMedia(): Promise<ScreenRunResult | null> {
  const settings = getSettings()
  if (!settings.media_screen_enabled) return null
  if (!isClaudeConfigured()) return null
  if (countPendingScreen() === 0) return null

  // 전체 검사가 돌고 있으면 그쪽이 다 본다 — 같은 사진을 두 번 보내지 않는다
  return screenDaily(200)
}

/** 과부하로 접힌 날 다시 해 보기까지 기다리는 시간 */
const SCREEN_OVERLOAD_RETRY_MS = 30 * 60_000

/**
 * 사진 자동 검사 — 5분마다 보고, 정한 시각이 지났는데 오늘 아직 안 돌았으면 한 번 돈다 (2026-11-13 사용자).
 * 예전엔 03:40 고정 cron 이라 맥이 자는 동안 지나가면 그날은 건너뛰었다 (11/10 이후 238장이 쌓였다).
 */
export async function screenMediaIfDue(now = new Date()): Promise<boolean> {
  const settings = getSettings()
  if (!settings.media_screen_auto) return false
  const today = seoulDateKey(now)
  if (settings.media_screen_last_date === today) return false
  const local = seoulParts(now)
  if (local.hour * 60 + local.minute < screenMinute(settings.media_screen_time)) return false
  if ((globalThis.__threadsAutoScreenRetryAt ?? 0) > now.getTime()) return false
  // 먼저 적는다 — 검사 도중 실패해도 같은 날 5분마다 다시 비용을 쓰지 않게 (남은 것은 버튼으로)
  const previous = settings.media_screen_last_date
  setSetting('media_screen_last_date', today)
  const result = await screenMedia()
  // Bedrock 과부하로 일찍 접힌 날은 '오늘 검사함' 을 되돌리고 30분 뒤 다시 해 본다 (11/14: 03:40 회차가 전부 503 으로
  // 실패했는데 그날은 다시 돌지 않았다). 거절된 요청은 과금되지 않고, 차단기가 몇 장 만에 접는다.
  if (result?.overloaded) {
    setSetting('media_screen_last_date', previous)
    globalThis.__threadsAutoScreenRetryAt = now.getTime() + SCREEN_OVERLOAD_RETRY_MS
    logWarn('scheduler', 'Bedrock 과부하로 사진 자동 검사를 멈췄습니다. 30분 뒤 다시 해 봅니다.')
  }
  return true
}

declare global {
  /** 과부하로 접힌 사진 자동 검사를 다시 해 볼 시각 (ms) */
  var __threadsAutoScreenRetryAt: number | undefined
}


/* ── 5. variation-maker ───────────────────────────────────── */

export { VARIATION_GAP_LIMITS, gapMinutes, nextVariationGapMs, nextVariationRun, variationEvery } from '@/lib/scheduler/variation-schedule'

/**
 * 사진 변형본을 미리 만든다 — 정한 간격마다 1장, 또는 쉬지 않고 한 장씩 차례대로.
 *
 * 잡은 1초마다 깨어나 할 일이 있는지만 본다. cron 으로는 매번 다른 간격을 줄 수 없어서다.
 * - 간격 모드: `variation_next_at` 이 지났으면 1장 넣고 다음 시각을 정한다. 맥이 자다 깨도 1장만 넣는다.
 * - 쉬지 않고 모드: 대기열이 비어 있을 때만 1장 넣는다 — 한 번에 한 장씩, 끝나면 바로 다음 장.
 *
 * 게시 경로에서는 절대 부르지 않는다(1장에 ~45초). 여기서 만들어 둔 결과를 본문 생성기가 첨부한다.
 * 직접 만들지 않고 변형 대기열에 넣는다 — 화면에서 사람이 누른 것과 같은 줄에 서서
 * 동시 실행 상한(5장)을 함께 지키고, 같은 사진을 두 곳에서 만들지 않는다.
 */
export async function makeVariations(now = Date.now()): Promise<void> {
  const settings = getSettings()
  if (!settings.variation_auto || !settings.image_variation_enabled || !isAzureImageConfigured()) return

  if (settings.variation_continuous) {
    const { jobs } = variationProgress()
    if (jobs.length) return
  } else {
    const gap = gapMinutes(settings)
    const due = parseDbTime(settings.variation_next_at)?.getTime()
    // 시계가 바뀌어 한참 뒤로 잡힌 값은 믿지 않는다 — 최대 간격보다 멀면 지금 넣는다
    if (due !== undefined && now < due && due - now <= gap.max * 60_000) return
    // 다음 시각을 먼저 정한다 — 대기열에 못 넣어도 1초마다 다시 시도하지 않게
    setSetting('variation_next_at', toIso(new Date(now + nextVariationGapMs(gap))))
  }

  const filename = await enqueueNextAutoVariation()
  if (filename) logInfo('scheduler', `사진 변형 대기열에 넣었습니다: ${filename}`)
}

/* ── 6. token-refresher ───────────────────────────────────── */

// 스케줄러가 꺼져 있어도 돌아야 해서 token-autorefresh 로 옮겼다. 잡 목록에서도 같은 함수를 쓴다.
export { refreshTokenIfNeeded } from '@/lib/services/token-autorefresh'

/* ── 7. reply-monitor ─────────────────────────────────────── */

/**
 * 받은 답글을 확인한다. 초안은 만들지 않는다 — 사람이 댓글 관리 화면에서 '모두 만들기'나
 * 글별 버튼을 눌러야 만든다.
 *
 * **주기를 코드가 직접 판정한다.** cron 표현식은 스케줄러 등록 시점에 고정되는데
 * `reply_check_interval_min` 은 설정 화면에서 언제든 바뀐다. 그래서 잡은 10분마다
 * 깨어나 마지막 확인 시각을 보고 "아직 이르면 그냥 돌아간다". 설정을 바꾸려고
 * 서버를 재시작해야 하는 상황을 만들지 않기 위한 선택이다. (2026-11-09 부터 5분마다 깨어난다 — 새 글 직후 15분 주기)
 */
export async function checkReplies(): Promise<void> {
  const settings = getSettings()
  if (!hasToken() && !isMockMode()) return
  if (apiPause('replies')) return

  // 아침: 게시 시작 전에 만들어 두고 못 올린 자동 답글은 지금 시각에 맞게 다시 만든다 (주기와 상관없이 먼저)
  const refreshed = refreshOvernightReplies()
  const open = !msUntilActiveHours()
  if (refreshed && open) await draftAutomatically()

  // 새 글을 올린 뒤 3시간은 15분마다 — 첫 반응에 빨리 답할수록 노출이 늘어난다
  const intervalMs = effectiveReplyIntervalMin().minutes * 60_000
  const last = parseDbTime(settings.last_reply_check_at)
  // 게시가 열린 뒤 첫 확인은 주기를 기다리지 않는다 — 밤새 모은 댓글에 아침 시각으로 바로 초안을 만든다
  const opened = parseDbTime(todayOpenedAt())
  const firstSinceOpen = Boolean(opened && last && last.getTime() < opened.getTime())
  if (last && !firstSinceOpen && Date.now() - last.getTime() < intervalMs) return

  // 확인했다는 사실을 먼저 남긴다 — 중간에 실패해도 다음 주기까지 쉬게 해서
  // API 오류가 반복되는 동안 10분마다 같은 실패를 되풀이하지 않는다.
  setSetting('last_reply_check_at', toIso(new Date()))

  await fetchNewReplies()

  // 게시 가능 시간 밖에서는 모으고 판정만 한다 — 밤에 쓴 "자러 갈게" 가 아침에 올라가지 않게 (2026-11-10 사용자).
  // 밤에 모은 댓글은 아침 첫 확인에서 그 시각에 맞게 초안을 만든다.
  if (!open) return
  await draftAutomatically()
}

/**
 * 설정 → 댓글 자동화. 끄면 초안은 받은 댓글 화면의 버튼으로만 만든다.
 * 새 댓글 전부를 오래된 순서로 하나씩 만든다 (2026-11-08 사용자 결정 — 예전에는 확인 한 번에 5개까지였다).
 * 자동 게시면 만든 초안이 승인 상태가 되고, 게시 잡이 2분마다 대기열에 넣어 수동 답글과 같은 무작위 간격으로
 * 앞의 답글이 올라간 뒤에 다음 답글을 올린다 (background-work.ts claimPublish).
 */
async function draftAutomatically(): Promise<void> {
  const auto = replyAutomation()
  if (!auto.draft || apiPause('replies')) return
  const drafts = await draftPendingReplies(AUTO_DRAFT_SAFETY_CAP, { autoPublish: auto.publish })
  const made = drafts.filter((d) => d.ok).length
  const skipped = drafts.filter((d) => !d.ok && d.skipped).length
  if (made || skipped) logInfo('replies', `답글 초안 자동 생성 ${made}개${skipped ? `, AI 생략 ${skipped}개` : ''}${auto.publish ? ' (자동 게시 — 순서대로 간격을 두고 올립니다)' : ' (답글 승인 큐)'}`)
  if (drafts.length >= AUTO_DRAFT_SAFETY_CAP) logWarn('replies', `새 댓글이 많아 ${AUTO_DRAFT_SAFETY_CAP}개까지만 만들었습니다. 나머지는 다음 확인 때 이어서 만듭니다.`)
}

/* ── 9. metrics-collector ─────────────────────────────────── */

/**
 * 계정·게시물 인사이트 스냅샷을 남긴다 (6시간마다).
 *
 * 인사이트 API 는 누적값만 주므로 증감은 스냅샷 간 차이로 계산한다 → 수집이 끊기면
 * 그 구간의 성장 폭을 영구히 알 수 없다. 그래서 실패해도 잡을 멈추지 않고 다음 주기에
 * 다시 시도하며, 여기서 별도 로그를 남기지 않는다 (collectMetrics 가 이미 남긴다).
 */
/** 쿠팡파트너스 실적 — 하루 한 번. Open API 로 받는다 */
export async function coupangReportJob(): Promise<void> {
  const { fetchCoupangReportIfDue } = await import('@/lib/coupang/report')
  await fetchCoupangReportIfDue()
}

export async function collectMetricsJob(): Promise<void> {
  // 앱이 켜져 있으면 스케줄러와 따로 도는 수집(metrics-autorun)이 있다 — 같은 6시간 판정을 써서 두 번 모으지 않는다
  await collectMetricsIfDue()
}

/* ── 잡 목록 ──────────────────────────────────────────────── */

/** cron 표현식은 모두 Asia/Seoul 기준으로 해석된다 (index.ts 에서 timezone 지정). */
export const JOBS: JobDef[] = [
  {
    name: 'daily-planner',
    needs: 'posts',
    label: '하루 계획',
    cron: '5 0 * * *',
    every: '매일 00:05',
    description: '오늘 올릴 글 개수와 시각을 정한다',
    group: 'posting',
    run: planToday,
  },
  {
    name: 'content-generator',
    needs: 'posts',
    label: '본문 생성',
    cron: '*/5 * * * *',
    every: '5분마다',
    description: `예정 ${GEN_LEAD_MINUTES}분 전에 글을 쓴다`,
    group: 'posting',
    run: generateDueSlots,
  },
  {
    name: 'publisher',
    needs: 'any',
    label: '게시',
    cron: '*/2 * * * *',
    every: '2분마다',
    description: '승인된 글을 예정 시각에 올린다',
    group: 'posting',
    run: publishDue,
  },
  {
    name: 'media-scanner',
    needs: 'posts',
    label: '미디어 스캔',
    cron: '*/10 * * * *',
    every: '10분마다',
    description: '폴더에 넣은 새 사진·영상을 등록한다',
    group: 'media',
    run: scanMedia,
  },
  {
    name: 'media-screener',
    // 게시글·댓글 자동화와 따로 켜고 끈다 (미디어 메뉴의 '사진 자동 검사')
    needs: 'screen',
    label: '사진 검사',
    // 5분마다 보고 정한 시각(설정)이 지나면 하루 한 번 — 맥이 자는 동안 지나가도 깨어난 뒤 돈다
    cron: '*/5 * * * *',
    every: '매일 정한 시각',
    description: '게시하면 안 되는 사진을 걸러 낸다',
    group: 'media',
    run: async () => { await screenMediaIfDue() },
  },
  {
    name: 'variation-maker',
    needs: 'posts',
    label: '사진 변형',
    // 1초마다 깨어나되 실제로 넣는 시각(정한 간격, 초 단위 무작위)이나 쉬지 않고 넣을지는 잡이 정한다
    cron: '* * * * * *',
    exact: true,
    every: '미디어 메뉴에서 정한 간격',
    description: '게시에 쓸 변형본을 1장씩 만든다',
    group: 'media',
    run: () => makeVariations(),
  },
  {
    name: 'token-refresher',
    needs: 'any',
    label: '토큰 갱신',
    cron: '0 9 * * *',
    every: '매일 09:00',
    description: '만료 14일 전부터 토큰을 갱신한다',
    group: 'account',
    run: refreshTokenIfNeeded,
  },
  {
    name: 'reply-monitor',
    needs: 'replies',
    label: '답글 확인',
    // 5분마다 깨어나되 실제 실행 여부는 주기 설정(새 글 직후 3시간은 15분)을 보고 잡이 정한다
    cron: '*/5 * * * *',
    every: '설정한 주기마다',
    description: '댓글을 모으고, 켜 두면 답글 초안을 만든다',
    group: 'engagement',
    run: checkReplies,
  },
  {
    name: 'coupang-report',
    needs: 'posts',
    label: '쿠팡 실적',
    cron: '30 9 * * *',
    every: '매일 09:30',
    description: '쿠팡파트너스의 클릭·주문·수익을 받아 온다',
    group: 'engagement',
    run: coupangReportJob,
  },
  {
    name: 'metrics-collector',
    needs: 'any',
    label: '지표 수집',
    // 정시를 피해 10분 지연 — 다른 정시 잡과 겹쳐 API 호출이 몰리지 않게
    cron: '10 */6 * * *',
    every: '6시간마다',
    description: '팔로워·조회수와 글 성과를 기록한다',
    group: 'engagement',
    run: collectMetricsJob,
  },
]
