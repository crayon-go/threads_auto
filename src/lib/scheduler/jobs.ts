/**
 * 스케줄러 잡 본체. cron 등록은 index.ts 가 한다.
 *
 * 이 파일이 지키려는 것
 * 1. **잡은 절대 예외를 밖으로 던지지 않아도 되게** 각자 안에서 실패를 흡수한다.
 *    (index.ts 의 래퍼가 한 번 더 잡지만, 여기서 사람이 읽을 로그를 남기는 게 목적이다.)
 * 2. **같은 날 계획을 두 번 세우지 않는다.** 00:05 cron 과 부팅 직후 catch-up 이 같은
 *    함수를 부르므로 `last_planned_date` 설정값으로 멱등성을 만든다.
 * 3. **돈이 드는 경로를 잡 안에서만 돌린다.** 이미지 변형은 1장에 ~114초·~$0.26 이라
 *    별도 잡에서 한 번에 1장씩만 만든다. 실패한 사진을 30분마다 재시도해 돈을 태우지
 *    않도록 media_assets.note 에 표시를 남긴다(media-manager 쪽에서 처리).
 * 4. **올릴 수 없는 상태에서 생성하지 않는다.** 토큰이 없거나 Claude 키가 없으면
 *    글을 만들지 않는다 — 목업 문장이 자동 게시 모드에서 그대로 올라가면 안 된다.
 * 5. **Meta 가 API 를 차단한 동안에는 호출하는 잡을 쉬게 한다.** 차단은 모든 엔드포인트에
 *    똑같이 걸려서 2분마다 게시를 시도하면 attempt_count 만 소진돼 글이 failed 로 확정되고,
 *    차단이 풀린 뒤 사람이 하나씩 다시 승인해야 한다. 대신 지표 수집(6시간마다)은 계속
 *    돌려서 **차단이 풀렸는지 확인하는 탐지기**로 쓴다 — 성공하면 API 클라이언트가
 *    차단 표시를 스스로 지운다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { isApiBlocked } from '@/lib/api-block'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { isMockMode } from '@/lib/env'
import { createDraft } from '@/lib/services/composer'
import { generateNewPost } from '@/lib/services/content-generator'
import { scoutKeywords } from '@/lib/services/keyword-scout'
import { scanInbox } from '@/lib/services/media-manager'
import { enqueueNextAutoVariation } from '@/lib/services/variation-queue'
import { countPendingScreen, screenPending } from '@/lib/services/media-screener'
import { collectMetrics } from '@/lib/services/metrics-collector'
import { dueForPublish, publishPost } from '@/lib/services/publisher'
import type { PostRow } from '@/lib/services/queue'
import { draftPendingReplies, fetchNewReplies } from '@/lib/services/reply-monitor'
import { refreshTokenNow } from '@/lib/services/token-manager'
import { getSettings, hasToken, setSetting } from '@/lib/settings'
import {
  SQL_NOW,
  formatSeoul,
  parseDbTime,
  seoulDateKey,
  seoulParts,
  seoulToUtc,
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
const GEN_LEAD_MINUTES = 30
/** 계획을 세울 때 "지금부터 이만큼 뒤" 부터 슬롯을 잡는다 (생성 리드타임 확보) */
const PLAN_BUFFER_MINUTES = GEN_LEAD_MINUTES
/** 예정 시각을 이만큼 넘긴 슬롯은 포기한다 — 계획과 다른 시간대에 올리는 건 의미가 없다 */
const SLOT_STALE_MINUTES = 120
/** 한 주기에 생성할 슬롯 수 — 1개에 30~60초라 주기(5분)를 넘기지 않게 제한한다 */
const MAX_GEN_PER_CYCLE = 2
/** 생성 실패 재시도 한도. posts.attempt_count 를 같이 쓴다 */
const MAX_GEN_ATTEMPTS = 3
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

/* ── 1. daily-planner ─────────────────────────────────────── */

function randInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1))
}

/** ISO 시각 → Asia/Seoul 기준 자정으로부터의 분. 파싱 불가면 null */
function minuteOfDaySeoul(iso: string | null | undefined): number | null {
  const d = parseDbTime(iso)
  if (!d) return null
  const p = seoulParts(d)
  return p.hour * 60 + p.minute
}

/**
 * 허용 시간대 안에서 서로 `gapMin` 이상 떨어진 시각을 `count` 개 고른다.
 *
 * 랜덤 배치를 먼저 시도하고(자연스러운 간격이 목적), 시간대가 빡빡해 다 못 채우면
 * 앞에서부터 훑어 채운다. 설정 화면이 `(N-1)*gap <= 시간대` 를 이미 검증하지만,
 * 하루 중간에 서버가 켜지면 남은 시간대가 좁아져 여기서 다시 맞춰야 한다.
 */
function pickSlotMinutes(opts: {
  startMin: number
  endMin: number
  count: number
  gapMin: number
  /** 이미 예약·게시된 시각 (분) */
  taken: number[]
}): number[] {
  const { startMin, endMin, count, gapMin, taken } = opts
  const span = endMin - startMin
  if (span < 0 || count <= 0) return []

  const chosen: number[] = []
  const fits = (m: number) =>
    taken.every((t) => Math.abs(t - m) >= gapMin) &&
    chosen.every((c) => Math.abs(c - m) >= gapMin)

  for (let i = 0; i < 300 && chosen.length < count; i++) {
    const m = startMin + Math.floor(Math.random() * (span + 1))
    if (fits(m)) chosen.push(m)
  }
  // 랜덤으로 못 채운 만큼은 결정적으로 채운다 (5분 단위로 훑는다)
  for (let m = startMin; m <= endMin && chosen.length < count; m += 5) {
    if (fits(m)) chosen.push(m)
  }
  return chosen.sort((a, b) => a - b)
}

/** 오늘 이미 예약됐거나 게시된 글의 시각 (분) — 간격 계산의 기준 */
function todaysTakenMinutes(dayKey: string): number[] {
  const rows = getDb()
    .prepare(
      `SELECT scheduled_at, published_at FROM posts
        WHERE type='post' AND status <> 'rejected'
          AND ((scheduled_at >= @start AND scheduled_at < @end)
            OR (published_at  >= @start AND published_at  < @end))`,
    )
    .all({
      start: toIso(seoulToUtc(dayKey, 0, 0)),
      end: toIso(seoulToUtc(dayKey, 24, 0)),
    }) as { scheduled_at: string | null; published_at: string | null }[]

  return rows
    .map((r) => minuteOfDaySeoul(r.published_at ?? r.scheduled_at))
    .filter((m): m is number => m !== null)
}

/**
 * 오늘의 게시 슬롯을 만든다 (매일 00:05 + 부팅 직후 catch-up).
 *
 * 본문 없는 `draft` 레코드를 예약 시각과 함께 만들어 둔다. 홈 타임라인이 이걸
 * "아직 생성 전 슬롯" 으로 보여 주고, content-generator 잡이 예정 시각 전에 채운다.
 *
 * 하루 개수를 다시 뽑지 않기 위해 `last_planned_date` 를 기록한다 — 안 그러면
 * 서버를 재시작할 때마다 "오늘 0개" 가 "오늘 2개" 로 바뀔 수 있다.
 */
export async function planToday(opts: { force?: boolean } = {}): Promise<void> {
  const settings = getSettings()
  const dayKey = seoulDateKey()

  if (!opts.force && settings.last_planned_date === dayKey) return

  const min = Math.min(settings.posts_per_day_min, settings.posts_per_day_max)
  const max = Math.max(settings.posts_per_day_min, settings.posts_per_day_max)
  const target = randInt(min, max)

  const taken = todaysTakenMinutes(dayKey)
  const need = target - taken.length

  // 계획을 세웠다는 사실은 결과와 무관하게 먼저 남긴다 (재시작 시 재추첨 방지)
  setSetting('last_planned_date', dayKey)

  if (target === 0) {
    logInfo('scheduler', `오늘(${dayKey})은 게시하지 않습니다 — 추첨 결과 0개`)
    return
  }
  if (need <= 0) {
    logInfo('scheduler', `오늘(${dayKey}) 계획 ${target}개 — 이미 ${taken.length}개가 잡혀 있어 추가하지 않습니다`)
    return
  }

  const p = seoulParts()
  const nowMin = p.hour * 60 + p.minute
  const startMin = Math.max(settings.active_hours_start * 60, nowMin + PLAN_BUFFER_MINUTES)
  const endMin = settings.active_hours_end * 60

  if (startMin > endMin) {
    logInfo(
      'scheduler',
      `오늘(${dayKey}) 남은 허용 시간대가 없어 예약을 만들지 않습니다 ` +
        `(${settings.active_hours_start}시–${settings.active_hours_end}시)`,
    )
    return
  }

  const minutes = pickSlotMinutes({
    startMin,
    endMin,
    count: need,
    gapMin: settings.min_gap_minutes,
    taken,
  })

  const created: string[] = []
  for (const m of minutes) {
    const iso = toIso(seoulToUtc(dayKey, 0, m))
    const res = createDraft(
      { type: 'post', text: '', media_type: 'TEXT', scheduled_at: iso },
      { forceStatus: 'draft', allowEmpty: true },
    )
    if (res.ok) created.push(formatSeoul(iso))
    else logWarn('scheduler', `예약 슬롯 생성 실패: ${res.error}`)
  }

  if (created.length < need) {
    logWarn(
      'scheduler',
      `오늘(${dayKey}) ${need}개를 넣으려 했지만 ${created.length}개만 배치했습니다 — ` +
        `남은 시간대에 ${settings.min_gap_minutes}분 간격을 더 넣을 자리가 없습니다`,
    )
  }
  if (created.length > 0) {
    logInfo('scheduler', `오늘(${dayKey}) 게시 ${created.length}개 예약`, { times: created })
  }
}

/* ── 2. content-generator ─────────────────────────────────── */

/** 채울 수 없게 된 슬롯을 닫는다 (승인 큐에서 사라지고 이력에는 사유가 남는다) */
function dropSlot(slot: PostRow, reason: string): void {
  getDb()
    .prepare(
      `UPDATE posts SET status='rejected', error=?, updated_at=${SQL_NOW}
        WHERE id=? AND status='draft'`,
    )
    .run(reason, slot.id)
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
  const nowMs = Date.now()
  const cutoff = toIso(new Date(nowMs + GEN_LEAD_MINUTES * 60_000))
  const slots = getDb()
    .prepare(
      `SELECT * FROM posts
        WHERE type='post' AND status='draft' AND text=''
          AND scheduled_at IS NOT NULL AND scheduled_at <= ?
          AND attempt_count < ?
        ORDER BY scheduled_at
        LIMIT ?`,
    )
    .all(cutoff, MAX_GEN_ATTEMPTS, MAX_GEN_PER_CYCLE) as PostRow[]
  if (slots.length === 0) return

  // 예정 시각을 한참 넘긴 슬롯은 지금 채워도 의미가 없다 (맥이 자고 있었던 경우 등)
  const staleBefore = toIso(new Date(nowMs - SLOT_STALE_MINUTES * 60_000))
  const fresh = slots.filter((s) => {
    if (s.scheduled_at! >= staleBefore) return true
    dropSlot(s, `예정 시각이 ${SLOT_STALE_MINUTES}분 넘게 지나 건너뜁니다.`)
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
  if (isApiBlocked()) {
    logWarn(
      'scheduler',
      `Meta API 차단 중이라 예약 슬롯 ${fresh.length}개의 본문 생성을 건너뜁니다 — 차단이 풀린 뒤 다시 생성됩니다`,
    )
    return
  }

  for (const slot of fresh) {
    const result = await generateNewPost({ media: 'auto', slotPostId: slot.id })

    if (result.ok) {
      // 생성 실패로 올라간 카운트를 되돌린다 — publisher 의 재시도 여력과 같은 칸을 쓴다
      getDb().prepare('UPDATE posts SET attempt_count=0 WHERE id=?').run(slot.id)
      continue
    }

    const attempts = slot.attempt_count + 1
    const giveUp = attempts >= MAX_GEN_ATTEMPTS
    getDb()
      .prepare(
        `UPDATE posts SET attempt_count=?, error=?, status=?, updated_at=${SQL_NOW}
          WHERE id=? AND status='draft'`,
      )
      .run(attempts, result.error, giveUp ? 'rejected' : 'draft', slot.id)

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
 * 실제로 올라갔는지 확인한 뒤 사람이 다시 승인하는 편이 안전하다.
 */
export function recoverStuckPublishing(olderThanMinutes = STUCK_PUBLISH_MINUTES): number {
  const cutoff = toIso(new Date(Date.now() - olderThanMinutes * 60_000))
  const rows = getDb()
    .prepare("SELECT id FROM posts WHERE status='publishing' AND updated_at <= ?")
    .all(cutoff) as { id: number }[]
  if (rows.length === 0) return 0

  const stmt = getDb().prepare(
    `UPDATE posts SET status='failed', error=?, updated_at=${SQL_NOW}
      WHERE id=? AND status='publishing'`,
  )
  const reason =
    '게시 중 프로세스가 중단됐습니다. Threads 에 실제로 올라갔는지 확인한 뒤 다시 승인하세요.'
  for (const r of rows) stmt.run(reason, r.id)

  logError('scheduler', `게시 중 멈춘 글 ${rows.length}건을 실패로 내렸습니다`, {
    postIds: rows.map((r) => r.id),
  })
  return rows.length
}

/** 마지막으로 게시된 본글(답글 제외) 시각 (ms). 없으면 null */
function lastFeedPostAt(): number | null {
  const row = getDb()
    .prepare(
      "SELECT MAX(published_at) AS at FROM posts WHERE type='post' AND status='published'",
    )
    .get() as { at: string | null } | undefined
  const d = parseDbTime(row?.at)
  return d ? d.getTime() : null
}

/**
 * 게시 대기 중인 글을 올린다 (2분마다, noOverlap).
 *
 * **최소 간격을 게시 시점에도 확인한다.** 예약은 간격을 지켜 배치되지만, 맥이 자고
 * 있었거나 사람이 여러 건을 몰아 승인하면 여러 글이 동시에 "지난 예약" 이 된다.
 * 그대로 올리면 연달아 게시돼 스팸처럼 보인다. 답글·이어쓰기는 별도 쿼터이고
 * 대화의 흐름이 중요하므로 간격 제한을 적용하지 않는다.
 */
export async function publishDue(): Promise<void> {
  recoverStuckPublishing()

  if (!hasToken() && !isMockMode()) return
  // 차단 중에 2분마다 시도하면 attempt_count(최대 3회)가 6분 만에 바닥나고 글이 failed 로
  // 확정된다. 차단이 풀렸는지는 metrics-collector 가 6시간마다 확인한다.
  if (isApiBlocked()) return

  const due = dueForPublish(toIso(new Date()), MAX_PUBLISH_PER_CYCLE)
  if (due.length === 0) return

  const gapMs = Math.max(0, getSettings().min_gap_minutes) * 60_000
  let lastAt = lastFeedPostAt()
  let gapLogged = false

  for (const post of due) {
    if (post.type === 'post' && gapMs > 0 && lastAt !== null) {
      const elapsed = Date.now() - lastAt
      if (elapsed < gapMs) {
        if (!gapLogged) {
          gapLogged = true
          logInfo(
            'scheduler',
            `최소 간격까지 ${Math.ceil((gapMs - elapsed) / 60_000)}분 남아 게시를 미룹니다`,
            { postId: post.id, gapMinutes: gapMs / 60_000 },
          )
        }
        continue
      }
    }

    const result = await publishPost(post.id)
    // 실패 로그는 publisher 가 남긴다. 여기서는 간격 기준만 갱신한다.
    if (result.ok && post.type === 'post') lastAt = Date.now()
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
 * 결과를 `attachToPost` 가 그대로 쓴다. 변형본이 아직 없으면 원본으로 게시된다.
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
  if (isApiBlocked()) {
    logWarn('scheduler', 'Meta API 차단 중이라 토큰 갱신을 건너뜁니다 (재발급 호출도 막혀 있습니다)')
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
  if (isApiBlocked()) return

  const intervalMs = Math.max(5, settings.reply_check_interval_min) * 60_000
  const last = parseDbTime(settings.last_reply_check_at)
  if (last && Date.now() - last.getTime() < intervalMs) return

  // 확인했다는 사실을 먼저 남긴다 — 중간에 실패해도 다음 주기까지 쉬게 해서
  // API 오류가 반복되는 동안 10분마다 같은 실패를 되풀이하지 않는다.
  setSetting('last_reply_check_at', toIso(new Date()))

  const fetched = await fetchNewReplies()
  if (fetched.added === 0) return

  // 초안 생성은 Claude 키가 있을 때만. 목업 답글이 자동 모드에서 나가면 안 된다.
  if (!isClaudeConfigured()) {
    logWarn('scheduler', `Claude 키가 없어 답글 초안 ${fetched.added}건의 생성을 건너뜁니다`)
    return
  }
  const drafts = await draftPendingReplies(MAX_REPLY_DRAFTS_PER_CYCLE)
  const ok = drafts.filter((d) => d.ok).length
  if (ok > 0) logInfo('scheduler', `답글 초안 ${ok}건을 만들었습니다`)
}

/* ── 8. keyword-scout ─────────────────────────────────────── */

/**
 * 키워드로 남의 글을 발굴한다 (하루 2회).
 *
 * 앱 심사 미승인 상태에서는 검색이 내 글만 돌려주므로 `scoutKeywords` 가 스스로
 * 감지해 skip 한다. 그 감지 호출이 App Review 제출 요건("각 권한으로 최소 1회 성공
 * 호출")도 함께 채우므로, 미승인이어도 이 잡을 계속 돌리는 편이 낫다.
 */
export async function scoutNow(): Promise<void> {
  if (!hasToken() && !isMockMode()) return
  if (isApiBlocked()) return
  const r = await scoutKeywords()
  if (r.skipped) {
    // 매일 두 번 같은 경고를 남기면 로그가 이걸로 덮인다 — info 로 조용히 남긴다
    logInfo('scheduler', `키워드 발굴을 건너뜁니다: ${r.reason}`)
  }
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
    description: '새로 넣은 사진을 검사해 ready(통과) / blocked(격리) 로 나눈다',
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
    description: '내 글에 달린 답글을 수집하고 되질문형 답글 초안을 만든다',
    run: checkReplies,
  },
  {
    name: 'keyword-scout',
    label: '키워드 발굴',
    cron: '20 10,20 * * *',
    every: '매일 10:20, 20:20',
    description: '키워드로 남의 글을 찾아 댓글 초안을 만든다 (앱 심사 승인 시 동작)',
    run: scoutNow,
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
