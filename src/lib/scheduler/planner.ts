import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { createDraft } from '@/lib/services/composer'
import { pickCoupangMinutes, shariWindows } from '@/lib/coupang/timing'
import { cabinTopicsLeft } from '@/lib/services/cabin-series'
import { MAX_COUPANG_PER_DAY } from '@/lib/feed-cap'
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
 * 'N일에 M개' 에서 오늘 놓을 수 — 쿠팡글·사진 글·질문글·승무원 글이 같이 쓴다.
 *
 * 오늘로 끝나는 최근 j일(j = 1..N)마다 그 종류가 ceil(j·M/N) 개를 넘지 않는 한에서 최대한 놓는다.
 * 그래서 M개가 N일에 고르게 퍼지고(7일에 3개 → 1·0·1·0·1·0·0, 2일에 3개 → 2·1·2·1),
 * 개수를 올리면 다음 계획부터 바로 늘고, 내려도 직전 글과의 간격을 지킨 뒤에 나온다.
 * 지난 부족분을 몰아서 메우지 않는다 — 하루에 놓는 수는 ceil(M/N) 를 넘지 않는다.
 * @param pastByDay pastByDay[k] = k일 전(1..N-1) 그 종류의 글 수 (0 은 쓰지 않는다)
 */
export function nDayShare(opts: { everyDays: number; count: number; pastByDay: number[]; today: number; max: number }): number {
  const { everyDays: n, count: m } = opts
  if (!Number.isInteger(n) || !Number.isInteger(m) || n < 1 || m < 1 || opts.max <= 0) return 0
  let allowed = Infinity
  let past = 0
  for (let j = 1; j <= n; j++) {
    if (j > 1) past += opts.pastByDay[j - 1] ?? 0
    allowed = Math.min(allowed, Math.ceil((j * m) / n) - past - opts.today)
  }
  return Math.max(0, Math.min(allowed, opts.max))
}

/** 최근 N-1일(어제부터) 날마다 조건에 맞는 글 수 — 한국 날짜로 나눈다 (dayStart 가 한국 자정) */
function pastByDay(where: string, n: number, dayStart: number): number[] {
  const byDay = new Array<number>(Math.max(0, n)).fill(0)
  if (n <= 1) return byDay
  const rows = getDb().prepare(`SELECT COALESCE(published_at, scheduled_at, created_at) AS at FROM posts
    WHERE type='post' AND status<>'rejected' AND text<>'' AND (${where})
      AND julianday(COALESCE(published_at, scheduled_at, created_at)) >= julianday(?)
      AND julianday(COALESCE(published_at, scheduled_at, created_at)) < julianday(?)`)
    .all(toIso(new Date(dayStart - (n - 1) * 86_400_000)), toIso(new Date(dayStart))) as { at: string }[]
  for (const { at } of rows) {
    const t = parseDbTime(at)?.getTime()
    if (t === undefined) continue
    const k = Math.floor((dayStart - t) / 86_400_000) + 1
    if (k >= 1 && k < n) byDay[k]++
  }
  return byDay
}

/** 오늘 새로 놓을 쿠팡글 수 — 'N일에 M개' (2026-11-17 사용자: 글 비율 대신 날짜 기준으로, 바꾼 개수가 바로 반영되게) */
export function coupangShare(opts: { everyDays: number; count: number; dayStart: number; todayCoupang: number; max: number }): number {
  return nDayShare({ everyDays: opts.everyDays, count: opts.count, today: opts.todayCoupang, max: opts.max,
    pastByDay: pastByDay("kind='coupang'", opts.everyDays, opts.dayStart) })
}

/**
 * 일반글 자리의 표시 (2026-11-28 사용자: 비율을 글마다 확률로 정하니 사진 글이 며칠 안 나왔다 — 'N일에 M개' 로).
 * 사진·영상(photo), 승무원 소재(crew), 질문글(question). 계획 때 오늘 몫을 정해 자리에 고르게 나눠 둔다.
 * 센 글은 이미 쓴 일반글에서 — 사진은 첨부가 붙은 글, 승무원은 theme, 질문은 angle.
 */
export const SLOT_FLAGS = {
  photo: { where: "kind IS NULL AND media_type<>'TEXT'", every: 'media_every_days', count: 'media_count' },
  crew: { where: "kind IS NULL AND theme='crew'", every: 'crew_every_days', count: 'crew_count' },
  question: { where: "kind IS NULL AND angle='question'", every: 'question_every_days', count: 'question_count' },
} as const
export type SlotFlag = keyof typeof SLOT_FLAGS

/** n 자리 중 k 자리를 고르게 — 2자리 1개면 [1], 3자리 2개면 [0, 2] (글·사진이 번갈아 나오게) */
export function spreadPick(n: number, k: number): number[] {
  const take = Math.max(0, Math.min(k, n))
  return Array.from({ length: take }, (_, i) => Math.min(n - 1, Math.floor(((i + 0.5) * n) / take)))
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
    let normalToday = 0
    let coupangToday = 0
    let shariToday = 0
    let cabinToday = 0
    const taken: number[] = []
    for (const row of rows) {
      const scheduled = parseDbTime(row.scheduled_at)?.getTime()
      const published = parseDbTime(row.published_at)?.getTime()
      const isToday = (at: number | undefined) =>
        at !== undefined && at >= dayStart && at < dayEnd
      // Count a post once, even when both timestamps fall today. Failed scheduled
      // posts still reserve capacity: they can be re-approved, unlike rejected slots.
      if (isToday(scheduled) || isToday(published)) {
        count++
        if (row.kind === 'coupang') coupangToday++
        else normalToday++
        if (row.kind === 'shari') shariToday++
        if (row.kind === 'cabin') cabinToday++
      }
      const effective = published ?? scheduled
      if (effective !== undefined) {
        // Relative minutes retain previous-day offsets and sub-minute precision.
        taken.push((effective - dayStart) / 60_000)
      }
    }

    // 2026-12-13 대개편: 하루 글 수(min~max)는 일상글 수다. 쿠팡글은 'N일에 M개' 로 따로 놓는다 (사용자: "쿠팡글 10건을 기본으로
    // 올리고 그 사이사이에 일상글"). 예전에는 쿠팡글이 하루 글 수 안에 들어 있었다
    const need = Math.max(0, Math.min(target, max) - normalToday)
    const startMin = Math.max(startHour * 60, Math.ceil((now.getTime() - dayStart) / 60_000) + PLAN_BUFFER_MINUTES)
    const endMin = endHour * 60 - 1
    // 쿠팡글은 사람들이 많이 볼 시간대(timing.ts)에 먼저 놓는다. 시간대 창은 하루 8자리 안팎이라 그보다 많으면 남은 쿠팡글을
    // 하루에 고르게 펼친다 (22:30 까지, 모자라면 끝 시각까지). 그 다음 남은 자리를 일반글로 채운다
    const gap = Math.max(1, gapMin)
    const coupangWanted = coupangShare({ everyDays: settings.coupang_every_days, count: settings.coupang_count, dayStart,
      todayCoupang: coupangToday, max: MAX_COUPANG_PER_DAY })
    const peakCoupang = pickCoupangMinutes({
      count: coupangWanted,
      weekend: isWeekend(dayKey),
      earliest: startMin,
      latest: endMin,
      fits: (minute, chosen) => [...taken, ...chosen].every((t) => Math.abs(t - minute) >= gap),
    })
    const coupangMinutes = [...peakCoupang, ...pickSpreadMinutes({ startMin, endMin: Math.min(endMin, EVENING_SLOT.to), lateEndMin: endMin,
      count: coupangWanted - peakCoupang.length, gapMin, taken: [...taken, ...peakCoupang] })].sort((a, b) => a - b)
    // 스하리 프로젝트 글 — N일에 M개, 점심 전후·저녁에 (2026-11-10. 2026-12-06 'N일에 한 번' 에서 'N일에 M개' 로)
    const weekend = isWeekend(dayKey)
    const shariCount = nDayShare({ everyDays: settings.shari_every_days, count: settings.shari_count, today: shariToday,
      max: need, pastByDay: pastByDay("kind='shari'", settings.shari_every_days, dayStart) })
    const shariMinutes = shariCount > 0
      ? pickCoupangMinutes({
        count: shariCount,
        weekend,
        windows: shariWindows(weekend),
        earliest: startMin,
        latest: endMin,
        fits: (minute, chosen) => [...taken, ...coupangMinutes, ...chosen].every((t) => Math.abs(t - minute) >= gap),
      })
      : []
    // 저녁 고정 자리 (2026-11-19 사용자) — 20~24시 글이 댓글이 가장 많았다(평균 26개). 일반글·스하리 글이 저녁 창에
    // 하나도 없으면 일반글 한 자리를 먼저 거기에 놓는다. 쿠팡글은 반응이 적어 세지 않는다
    const normalCount = need - shariMinutes.length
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
    // 기내 TMI 시리즈 — N일에 M개, 일반글 자리를 시리즈로 쓴다. 저녁 고정 자리가 있으면 그 자리(댓글이 가장 많은 시간)부터,
    // 나머지는 하루에 고르게. 소재가 남은 만큼만
    const cabinCount = nDayShare({ everyDays: settings.cabin_every_days, count: settings.cabin_count, today: cabinToday,
      max: normalMinutes.length, pastByDay: pastByDay("kind='cabin'", settings.cabin_every_days, dayStart) })
    const cabinLeft = cabinCount > 0 ? Math.min(cabinCount, cabinTopicsLeft()) : 0
    const others = normalMinutes.filter((m) => !eveningMinutes.includes(m)).sort((a, b) => a - b)
    const cabinMinutes = new Set([...eveningMinutes, ...spreadPick(others.length, cabinLeft).map((i) => others[i])].slice(0, cabinLeft))
    // 일반글 자리마다 사진·승무원·질문 표시 — 'N일에 M개' 몫을 고르게 나눈다. 승무원 글은 글만이라 사진 자리와 겹치지 않고,
    // 질문글은 승무원 글과 겹치지 않는다 (승무원 글은 정보형, content-generator)
    const plain = normalMinutes.filter((m) => !cabinMinutes.has(m)).sort((a, b) => a - b)
    const todayCount = (flag: SlotFlag) => (db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE type='post' AND status<>'rejected' AND text<>''
      AND (${SLOT_FLAGS[flag].where}) AND julianday(COALESCE(published_at, scheduled_at, created_at)) >= julianday(?)
      AND julianday(COALESCE(published_at, scheduled_at, created_at)) < julianday(?)`).get(toIso(new Date(dayStart)), toIso(new Date(dayEnd))) as { n: number }).n
    const share = (flag: SlotFlag, max: number) => nDayShare({
      everyDays: settings[SLOT_FLAGS[flag].every], count: settings[SLOT_FLAGS[flag].count], max,
      today: todayCount(flag), pastByDay: pastByDay(SLOT_FLAGS[flag].where, settings[SLOT_FLAGS[flag].every], dayStart),
    })
    const flags = new Map<number, SlotFlag[]>(plain.map((m) => [m, []]))
    const mark = (flag: SlotFlag, among: number[]) => {
      for (const i of spreadPick(among.length, share(flag, among.length))) flags.get(among[i])!.push(flag)
    }
    mark('photo', plain)
    mark('crew', plain.filter((m) => !flags.get(m)!.includes('photo')))
    mark('question', plain.filter((m) => !flags.get(m)!.includes('crew')))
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
      else if (cabinMinutes.has(minute)) db.prepare("UPDATE posts SET kind='cabin' WHERE id=?").run(result.id)
      else db.prepare('UPDATE posts SET slot_plan=? WHERE id=?').run(JSON.stringify(flags.get(minute) ?? []), result.id)
      times.push(scheduledAt)
    }
    const coupang = coupangMinutes.length
    const shari = shariMinutes.length

    if (times.length < need + coupangWanted) {
      logWarn('scheduler', `오늘(${dayKey}) 예약 ${need + coupangWanted}개 중 ${times.length}개만 배치했습니다. 남은 시간대에 최소 ${gapMin}분 간격을 확보할 수 없습니다.`)
    }
    logInfo('scheduler', `오늘(${dayKey}) 게시 계획 일상글 ${target}개 + 쿠팡글 ${coupangWanted + coupangToday}개: 기존 ${count}개, 새 예약 ${times.length}개${coupang ? ` (쿠팡글 ${coupang}개)` : ''}${shari ? ` (스하리 프로젝트 ${shari}개)` : ''}${cabinMinutes.size ? ` (기내 TMI ${cabinMinutes.size}개)` : ''}`, { times })
    setSetting('last_planned_date', dayKey)
    setSetting('last_planned_target', target)
  }).immediate()
}
