import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { createDraft } from '@/lib/services/composer'
import { getSettings, setSetting } from '@/lib/settings'
import { parseDbTime, seoulDateKey, seoulToUtc, sqlTime, toIso } from '@/lib/time'

export const PLAN_BUFFER_MINUTES = GENERATION_WINDOW.leadMinutes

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
 * 오늘 글을 시간순으로 세워 두 번째, 네 번째 … 자리를 쿠팡글로 정한다 (2026-11-07 사용자 결정).
 * 일반 → 쿠팡 → 일반 → 쿠팡 → 일반 — 쿠팡글끼리 붙지 않고 첫 글은 늘 일반글이다.
 * 이미 정해진 글(직접 올린 글, 앞서 정한 쿠팡글)은 그대로 두고 새로 만든 빈 슬롯만 정한다.
 * @returns 새로 쿠팡글로 정한 슬롯 수
 */
export function assignCoupangSlots(dayStart: number, dayEnd: number, newSlots: number[], perDay: number): number {
  if (!newSlots.length || !Number.isInteger(perDay) || perDay <= 0) return 0
  const db = getDb()
  const rows = db.prepare(`SELECT id, kind, COALESCE(published_at, scheduled_at) AS at FROM posts
    WHERE type='post' AND status<>'rejected' AND COALESCE(published_at, scheduled_at) IS NOT NULL`)
    .all() as { id: number; kind: string | null; at: string }[]
  const today = rows
    .map((r) => ({ ...r, ms: parseDbTime(r.at)?.getTime() ?? NaN }))
    .filter((r) => r.ms >= dayStart && r.ms < dayEnd)
    .sort((a, b) => a.ms - b.ms || a.id - b.id)
  const fresh = new Set(newSlots)
  let coupang = today.filter((r) => r.kind === 'coupang').length
  const mark = db.prepare("UPDATE posts SET kind='coupang' WHERE id=? AND kind IS NULL AND text=''")
  let marked = 0
  for (let i = 1; i < today.length && coupang < perDay; i += 2) {
    const row = today[i]
    // 바로 앞 글이 이미 쿠팡글이면 붙이지 않는다
    if (!fresh.has(row.id) || today[i - 1].kind === 'coupang') continue
    if (mark.run(row.id).changes) { row.kind = 'coupang'; coupang++; marked++ }
  }
  return marked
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
      `SELECT scheduled_at, published_at FROM posts
       WHERE type='post' AND status <> 'rejected'
          AND ((${sqlTime('scheduled_at')} >= julianday(@start) AND ${sqlTime('scheduled_at')} < julianday(@end))
            OR (${sqlTime('published_at')} >= julianday(@lookback) AND ${sqlTime('published_at')} < julianday(@end)))`,
    ).all({
      start: toIso(new Date(dayStart)),
      end: toIso(new Date(dayEnd)),
      lookback: toIso(new Date(dayStart - gapMin * 60_000)),
    }) as { scheduled_at: string | null; published_at: string | null }[]

    let count = 0
    const taken: number[] = []
    for (const row of rows) {
      const scheduled = parseDbTime(row.scheduled_at)?.getTime()
      const published = parseDbTime(row.published_at)?.getTime()
      const isToday = (at: number | undefined) =>
        at !== undefined && at >= dayStart && at < dayEnd
      // Count a post once, even when both timestamps fall today. Failed scheduled
      // posts still reserve capacity: they can be re-approved, unlike rejected slots.
      if (isToday(scheduled) || isToday(published)) count++
      const effective = published ?? scheduled
      if (effective !== undefined) {
        // Relative minutes retain previous-day offsets and sub-minute precision.
        taken.push((effective - dayStart) / 60_000)
      }
    }

    const need = Math.max(0, Math.min(target, max) - count)
    const minutes = pickSlotMinutes({
      startMin: Math.max(
        startHour * 60,
        Math.ceil((now.getTime() - dayStart) / 60_000) + PLAN_BUFFER_MINUTES,
      ),
      endMin: endHour * 60 - 1,
      count: need,
      gapMin,
      taken,
    })
    const times: string[] = []
    const created: number[] = []
    for (const minute of minutes) {
      const scheduledAt = toIso(seoulToUtc(dayKey, 0, minute))
      const result = createDraft(
        { type: 'post', text: '', media_type: 'TEXT', scheduled_at: scheduledAt },
        { forceStatus: 'draft', allowEmpty: true },
      )
      if (!result.ok) throw new Error(`예약 슬롯 생성 실패: ${result.error}`)
      times.push(scheduledAt)
      created.push(result.id)
    }
    const coupang = assignCoupangSlots(dayStart, dayEnd, created, settings.coupang_posts_per_day)

    if (times.length < need) {
      logWarn('scheduler', `오늘(${dayKey}) 예약 ${need}개 중 ${times.length}개만 배치했습니다. 남은 시간대에 최소 ${gapMin}분 간격을 확보할 수 없습니다.`)
    }
    logInfo('scheduler', `오늘(${dayKey}) 게시 계획 ${target}개: 기존 ${count}개, 새 예약 ${times.length}개${coupang ? ` (쿠팡글 ${coupang}개)` : ''}`, { times })
    setSetting('last_planned_date', dayKey)
  }).immediate()
}
