import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { createDraft } from '@/lib/services/composer'
import { pickCoupangMinutes, shariWindows } from '@/lib/coupang/timing'
import { shariDue } from '@/lib/services/shari-series'
import { getSettings, setSetting } from '@/lib/settings'
import { parseDbTime, seoulDateKey, seoulToUtc, sqlTime, toIso } from '@/lib/time'

export const PLAN_BUFFER_MINUTES = GENERATION_WINDOW.leadMinutes

/** 한국 날짜가 토·일요일인지 */
export function isWeekend(dayKey: string): boolean {
  const day = new Date(`${dayKey}T12:00:00+09:00`).getUTCDay()
  return day === 0 || day === 6
}

function randInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1))
}

function pickSlotMinutes(opts: {
  startMin: number
  endMin: number
  count: number
  gapMin: number
  taken: number[]
}): number[] {
  const { startMin, endMin, count, gapMin, taken } = opts
  if (startMin > endMin || count <= 0) return []

  const chosen: number[] = []
  // Even a zero minimum gap must not produce duplicate slots.
  const gap = Math.max(1, gapMin)
  const fits = (minute: number) =>
    taken.every((t) => Math.abs(t - minute) >= gap) &&
    chosen.every((t) => Math.abs(t - minute) >= gap)

  for (let i = 0; i < 300 && chosen.length < count; i++) {
    const minute = randInt(startMin, endMin)
    if (fits(minute)) chosen.push(minute)
  }
  // Interior random choices can block a feasible draw. Restart earliest-first,
  // preserving fixed reservations, to fit as many slots as possible.
  if (chosen.length < count) chosen.length = 0
  for (let minute = startMin; minute <= endMin && chosen.length < count; minute++) {
    if (fits(minute)) chosen.push(minute)
  }
  return chosen.sort((a, b) => a - b)
}

/** 비율을 맞추는 기간 — 하루 글 수가 들쭉날쭉해도 이 기간을 합쳐 글 N개 중 1개가 되게 한다 */
export const COUPANG_BALANCE_DAYS = 7

/**
 * 오늘 새로 놓을 쿠팡글 수 (2026-11-08 사용자: 쿠팡글은 1/3 또는 1/4).
 * 지난 6일 + 오늘 글을 합쳐 floor(합 / N) 개가 쿠팡글이 되도록 모자란 만큼만 놓는다.
 * 그래서 하루 1개인 날은 보통 일반글이고, 남는 몫은 다음 날로 넘어가 장기 비율이 맞는다.
 */
export function coupangShare(opts: { oneIn: number; dayStart: number; todayTotal: number; todayCoupang: number; max: number }): number {
  if (!Number.isInteger(opts.oneIn) || opts.oneIn < 2 || opts.max <= 0) return 0
  const since = toIso(new Date(opts.dayStart - (COUPANG_BALANCE_DAYS - 1) * 86_400_000))
  const until = toIso(new Date(opts.dayStart))
  const past = getDb().prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(kind='coupang'),0) AS coupang FROM posts
    WHERE type='post' AND status<>'rejected' AND text<>''
      AND julianday(COALESCE(published_at, scheduled_at, created_at)) >= julianday(?)
      AND julianday(COALESCE(published_at, scheduled_at, created_at)) < julianday(?)`)
    .get(since, until) as { total: number; coupang: number }
  const due = Math.floor((past.total + opts.todayTotal) / opts.oneIn) - past.coupang - opts.todayCoupang
  return Math.max(0, Math.min(due, opts.max))
}

/** Commit one KST day's draw, slots and marker together, including zero-slot days. */
export async function planToday(): Promise<void> {
  const db = getDb()
  // No awaits inside the transaction: another planner must see the committed marker.
  db.transaction(() => {
    const now = new Date()
    const dayKey = seoulDateKey(now)
    const settings = getSettings({ strict: true })
    // Legacy markers are authoritative too, even when no slots remain.
    if (settings.last_planned_date === dayKey) return

    const min = settings.posts_per_day_min
    const max = settings.posts_per_day_max
    const startHour = settings.active_hours_start
    const endHour = settings.active_hours_end
    const gapMin = settings.min_gap_minutes
    if (
      ![min, max, startHour, endHour, gapMin].every(Number.isInteger) ||
      min < 0 || min > max || max > 10 ||
      startHour < 0 || startHour > 23 || endHour <= startHour || endHour > 24 ||
      gapMin < 0 || gapMin > 720
    ) {
      throw new Error('하루 게시 계획 설정이 올바르지 않습니다.')
    }

    const target = randInt(min, max)
    const dayStart = seoulToUtc(dayKey, 0, 0).getTime()
    const dayEnd = seoulToUtc(dayKey, 24, 0).getTime()
    const rows = db.prepare(
      `SELECT scheduled_at, published_at, kind FROM posts
       WHERE type='post' AND status <> 'rejected'
          AND ((${sqlTime('scheduled_at')} >= julianday(@start) AND ${sqlTime('scheduled_at')} < julianday(@end))
            OR (${sqlTime('published_at')} >= julianday(@lookback) AND ${sqlTime('published_at')} < julianday(@end)))`,
    ).all({
      start: toIso(new Date(dayStart)),
      end: toIso(new Date(dayEnd)),
      lookback: toIso(new Date(dayStart - gapMin * 60_000)),
    }) as { scheduled_at: string | null; published_at: string | null; kind: string | null }[]

    let count = 0
    let coupangToday = 0
    const taken: number[] = []
    for (const row of rows) {
      const scheduled = parseDbTime(row.scheduled_at)?.getTime()
      const published = parseDbTime(row.published_at)?.getTime()
      const isToday = (at: number | undefined) =>
        at !== undefined && at >= dayStart && at < dayEnd
      // Count a post once, even when both timestamps fall today. Failed scheduled
      // posts still reserve capacity: they can be re-approved, unlike rejected slots.
      if (isToday(scheduled) || isToday(published)) { count++; if (row.kind === 'coupang') coupangToday++ }
      const effective = published ?? scheduled
      if (effective !== undefined) {
        // Relative minutes retain previous-day offsets and sub-minute precision.
        taken.push((effective - dayStart) / 60_000)
      }
    }

    const need = Math.max(0, Math.min(target, max) - count)
    const startMin = Math.max(startHour * 60, Math.ceil((now.getTime() - dayStart) / 60_000) + PLAN_BUFFER_MINUTES)
    const endMin = endHour * 60 - 1
    // 쿠팡글은 사람들이 많이 볼 시간대(timing.ts)에 먼저 놓고, 남은 자리를 일반글로 채운다
    const gap = Math.max(1, gapMin)
    const coupangMinutes = pickCoupangMinutes({
      count: coupangShare({ oneIn: settings.coupang_one_in, dayStart, todayTotal: count + need, todayCoupang: coupangToday, max: need }),
      weekend: isWeekend(dayKey),
      earliest: startMin,
      latest: endMin,
      fits: (minute, chosen) => [...taken, ...chosen].every((t) => Math.abs(t - minute) >= gap),
    })
    // 스하리 프로젝트 글 — N일에 한 번, 점심 전후·저녁에 하나 (2026-11-10)
    const weekend = isWeekend(dayKey)
    const shariMinutes = need - coupangMinutes.length > 0 && shariDue(settings.shari_every_days, dayStart)
      ? pickCoupangMinutes({
        count: 1,
        weekend,
        windows: shariWindows(weekend),
        earliest: startMin,
        latest: endMin,
        fits: (minute, chosen) => [...taken, ...coupangMinutes, ...chosen].every((t) => Math.abs(t - minute) >= gap),
      })
      : []
    const normalMinutes = pickSlotMinutes({
      startMin,
      endMin,
      count: need - coupangMinutes.length - shariMinutes.length,
      gapMin,
      taken: [...taken, ...coupangMinutes, ...shariMinutes],
    })
    const coupangSet = new Set(coupangMinutes)
    const shariSet = new Set(shariMinutes)
    const minutes = [...coupangMinutes, ...shariMinutes, ...normalMinutes].sort((a, b) => a - b)
    const times: string[] = []
    for (const minute of minutes) {
      const scheduledAt = toIso(seoulToUtc(dayKey, 0, minute))
      const result = createDraft(
        { type: 'post', text: '', media_type: 'TEXT', scheduled_at: scheduledAt },
        { forceStatus: 'draft', allowEmpty: true },
      )
      if (!result.ok) throw new Error(`예약 슬롯 생성 실패: ${result.error}`)
      if (coupangSet.has(minute)) db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(result.id)
      else if (shariSet.has(minute)) db.prepare("UPDATE posts SET kind='shari' WHERE id=?").run(result.id)
      times.push(scheduledAt)
    }
    const coupang = coupangMinutes.length
    const shari = shariMinutes.length

    if (times.length < need) {
      logWarn('scheduler', `오늘(${dayKey}) 예약 ${need}개 중 ${times.length}개만 배치했습니다. 남은 시간대에 최소 ${gapMin}분 간격을 확보할 수 없습니다.`)
    }
    logInfo('scheduler', `오늘(${dayKey}) 게시 계획 ${target}개: 기존 ${count}개, 새 예약 ${times.length}개${coupang ? ` (쿠팡글 ${coupang}개)` : ''}${shari ? ' (스하리 프로젝트 1개)' : ''}`, { times })
    setSetting('last_planned_date', dayKey)
    setSetting('last_planned_target', target)
  }).immediate()
}
