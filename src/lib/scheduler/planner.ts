import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { createDraft } from '@/lib/services/composer'
import { pickCoupangMinutes, shariWindows } from '@/lib/coupang/timing'
import { shariDue } from '@/lib/services/shari-series'
import { cabinDue } from '@/lib/services/cabin-series'
import { getSettings, setSetting } from '@/lib/settings'
import { parseDbTime, seoulDateKey, seoulToUtc, sqlTime, toIso } from '@/lib/time'

export const PLAN_BUFFER_MINUTES = GENERATION_WINDOW.leadMinutes

/**
 * 저녁 고정 자리 — 20:00~22:30 (그날 0시부터 분). 22:30 을 넘기면 댓글이 자정 뒤에 달려 답글이 아침까지 밀린다
 * (게시 가능 시간 밖에서는 답글을 올리지 않는다). 그래서 창을 24시가 아니라 22:30 에서 닫는다.
 */
export const EVENING_SLOT = { from: 20 * 60, to: 22 * 60 + 30 } as const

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

/**
 * 일반글을 하루에 고르게 놓는다 (2026-11-22 사용자: 일반글 세 자리가 모두 18시 뒤에 몰렸다).
 *
 * [startMin, endMin] 을 (그 안에 이미 놓인 글 + 새로 놓을 글) 수만큼 같은 너비로 나누고, 비어 있는 구간마다
 * 하나씩 그 안에서 무작위로 고른다. 이미 놓인 쿠팡글·스하리·저녁 자리가 구간 하나씩을 차지하므로 새 글은 그 사이 빈 시간으로 간다.
 * 구간 안에 간격을 지킬 자리가 없으면 남은 수는 [startMin, endMin] 전체에서, 그래도 모자라면 lateEndMin 까지 넓혀서 놓는다.
 */
function pickSpreadMinutes(opts: {
  startMin: number
  endMin: number
  lateEndMin: number
  count: number
  gapMin: number
  taken: number[]
}): number[] {
  const { startMin, endMin, lateEndMin, count, gapMin, taken } = opts
  if (count <= 0) return []
  const gap = Math.max(1, gapMin)
  const chosen: number[] = []
  const fits = (minute: number) => [...taken, ...chosen].every((t) => Math.abs(t - minute) >= gap)

  if (startMin <= endMin) {
    const inside = taken.filter((t) => t >= startMin && t <= endMin)
    const segments = inside.length + count
    const width = (endMin - startMin + 1) / segments
    const segmentOf = (minute: number) => Math.min(segments - 1, Math.floor((minute - startMin) / width))
    const occupied = new Set(inside.map(segmentOf))
    const free = Array.from({ length: segments }, (_, i) => i).filter((i) => !occupied.has(i))
    // 같은 구간에 이미 놓인 글이 둘 이상이면 빈 구간이 새 글보다 많다 — 어느 구간을 쓸지도 무작위로
    for (let i = free.length - 1; i > 0; i--) {
      const j = randInt(0, i)
      ;[free[i], free[j]] = [free[j], free[i]]
    }
    for (const segment of free.slice(0, count).sort((a, b) => a - b)) {
      const lo = Math.ceil(startMin + segment * width)
      const hi = Math.min(endMin, Math.ceil(startMin + (segment + 1) * width) - 1)
      let picked: number | undefined
      for (let i = 0; i < 50 && picked === undefined; i++) {
        const minute = randInt(lo, hi)
        if (fits(minute)) picked = minute
      }
      for (let minute = lo; minute <= hi && picked === undefined; minute++) {
        if (fits(minute)) picked = minute
      }
      if (picked !== undefined) chosen.push(picked)
    }
  }
  for (const end of [endMin, lateEndMin]) {
    if (chosen.length >= count) break
    chosen.push(...pickSlotMinutes({ startMin, endMin: end, count: count - chosen.length, gapMin, taken: [...taken, ...chosen] }))
  }
  return chosen.sort((a, b) => a - b)
}

/**
 * 오늘 새로 놓을 쿠팡글 수 — 'N일에 M개' (2026-11-17 사용자: 글 비율 대신 날짜 기준으로, 바꾼 개수가 바로 반영되게).
 *
 * 오늘로 끝나는 최근 j일(j = 1..N)마다 쿠팡글이 ceil(j·M/N) 개를 넘지 않는 한에서 최대한 놓는다.
 * 그래서 M개가 N일에 고르게 퍼지고(7일에 3개 → 1·0·1·0·1·0·0, 2일에 3개 → 2·1·2·1),
 * 개수를 올리면 다음 계획부터 바로 늘고, 내려도 직전 쿠팡글과의 간격을 지킨 뒤에 나온다.
 * 지난 부족분을 몰아서 메우지 않는다 — 하루에 놓는 수는 ceil(M/N) 를 넘지 않는다.
 */
export function coupangShare(opts: { everyDays: number; count: number; dayStart: number; todayCoupang: number; max: number }): number {
  const { everyDays: n, count: m, dayStart } = opts
  if (!Number.isInteger(n) || !Number.isInteger(m) || n < 1 || m < 1 || opts.max <= 0) return 0
  // byDay[k] = k일 전(1..N-1) 쿠팡글 수. 한국 날짜로 나눈다 (dayStart 가 한국 자정)
  const byDay = new Array<number>(n).fill(0)
  if (n > 1) {
    const rows = getDb().prepare(`SELECT COALESCE(published_at, scheduled_at, created_at) AS at FROM posts
      WHERE type='post' AND kind='coupang' AND status<>'rejected' AND text<>''
        AND julianday(COALESCE(published_at, scheduled_at, created_at)) >= julianday(?)
        AND julianday(COALESCE(published_at, scheduled_at, created_at)) < julianday(?)`)
      .all(toIso(new Date(dayStart - (n - 1) * 86_400_000)), toIso(new Date(dayStart))) as { at: string }[]
    for (const { at } of rows) {
      const t = parseDbTime(at)?.getTime()
      if (t === undefined) continue
      const k = Math.floor((dayStart - t) / 86_400_000) + 1
      if (k >= 1 && k < n) byDay[k]++
    }
  }
  let allowed = Infinity
  let past = 0
  for (let j = 1; j <= n; j++) {
    if (j > 1) past += byDay[j - 1]
    allowed = Math.min(allowed, Math.ceil((j * m) / n) - past - opts.todayCoupang)
  }
  return Math.max(0, Math.min(allowed, opts.max))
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
      count: coupangShare({ everyDays: settings.coupang_every_days, count: settings.coupang_count, dayStart, todayCoupang: coupangToday, max: need }),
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
    // 저녁 고정 자리 (2026-11-19 사용자) — 20~24시 글이 댓글이 가장 많았다(평균 26개). 일반글·스하리 글이 저녁 창에
    // 하나도 없으면 일반글 한 자리를 먼저 거기에 놓는다. 쿠팡글은 반응이 적어 세지 않는다
    const normalCount = need - coupangMinutes.length - shariMinutes.length
    const inEvening = (m: number) => m >= EVENING_SLOT.from && m <= EVENING_SLOT.to
    const eveningTaken = rows.some((row) => {
      if (row.kind === 'coupang') return false
      const at = parseDbTime(row.published_at)?.getTime() ?? parseDbTime(row.scheduled_at)?.getTime()
      return at !== undefined && at >= dayStart && inEvening((at - dayStart) / 60_000)
    }) || shariMinutes.some(inEvening)
    const eveningMinutes = settings.evening_slot && normalCount > 0 && !eveningTaken
      ? pickSlotMinutes({
        startMin: Math.max(startMin, EVENING_SLOT.from),
        endMin: Math.min(endMin, EVENING_SLOT.to),
        count: 1,
        gapMin,
        taken: [...taken, ...coupangMinutes, ...shariMinutes],
      })
      : []
    // 나머지 일반글은 하루에 고르게, 22:30 까지 (저녁 고정 자리와 같은 이유 — 그 뒤 글은 답글이 아침까지 밀린다)
    const rest = {
      startMin,
      count: normalCount - eveningMinutes.length,
      gapMin,
      taken: [...taken, ...coupangMinutes, ...shariMinutes, ...eveningMinutes],
    }
    const normalMinutes = [...eveningMinutes, ...(settings.spread_slots
      ? pickSpreadMinutes({ ...rest, endMin: Math.min(endMin, EVENING_SLOT.to), lateEndMin: endMin })
      : pickSlotMinutes({ ...rest, endMin }))]
    // 기내 TMI 시리즈 — 일반글 자리 하나를 시리즈로 쓴다. 저녁 고정 자리가 있으면 그 자리(댓글이 가장 많은 시간), 없으면 아무 자리
    const cabinMinute = normalMinutes.length > 0 && cabinDue(settings.cabin_every_days, dayStart)
      ? eveningMinutes[0] ?? normalMinutes[Math.floor(Math.random() * normalMinutes.length)]
      : undefined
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
      else if (minute === cabinMinute) db.prepare("UPDATE posts SET kind='cabin' WHERE id=?").run(result.id)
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
