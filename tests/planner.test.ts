import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateDueSlots } from '@/lib/scheduler/jobs'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { nDayShare, planToday, PLAN_BUFFER_MINUTES, spreadPick } from '@/lib/scheduler/planner'
import { createDraft } from '@/lib/services/composer'
import { getSettings, setSetting, setSettings, type Settings } from '@/lib/settings'
import { seoulDateKey, seoulToUtc, toIso } from '@/lib/time'
import { db } from './setup'

const day = '2026-01-15'
const at = (hour: number, minute = 0, date = day) => toIso(seoulToUtc(date, hour, minute))

function slots() {
  return db.prepare("SELECT scheduled_at FROM posts WHERE text='' ORDER BY scheduled_at")
    .all() as { scheduled_at: string }[]
}

function seed(opts: {
  status?: string
  type?: 'post' | 'reply' | 'self_thread'
  scheduled?: string | null
  published?: string | null
}) {
  const result = createDraft({ text: 'Existing post', type: opts.type, scheduled_at: opts.scheduled })
  if (!result.ok) throw new Error(result.error)
  db.prepare('UPDATE posts SET status=?, published_at=? WHERE id=?')
    .run(opts.status ?? 'approved', opts.published ?? null, result.id)
  return result.id
}

beforeEach(() => {
  vi.setSystemTime(new Date(at(0, 5)))
  vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setSettings({
    posts_per_day_min: 3,
    posts_per_day_max: 3,
    active_hours_start: 9,
    active_hours_end: 22,
    min_gap_minutes: 60,
    // 이 파일은 일반글 배치를 본다. 쿠팡글 시간대 배치는 tests/coupang.test.ts 에서 본다
    coupang_every_days: 0,
    shari_every_days: 0,
    cabin_every_days: 0,
    // 저녁 고정 자리는 아래 전용 테스트에서 본다 — 나머지는 슬롯이 놓이는 정확한 시각을 본다
    evening_slot: false,
    // 일반글 펼치기도 아래 전용 테스트에서 본다
    spread_slots: false,
  })
})

afterEach(() => {
  vi.mocked(Math.random).mockRestore()
  vi.mocked(console.log).mockRestore()
  vi.mocked(console.warn).mockRestore()
})

describe('atomic daily planning', () => {
  it('keeps a zero draw committed without redrawing after settings change', async () => {
    setSettings({ posts_per_day_min: 0, posts_per_day_max: 3 })
    await planToday()
    expect(slots()).toEqual([])
    expect(getSettings().last_planned_date).toBe(day)
    expect(Math.random).toHaveBeenCalledTimes(1)
    setSettings({ posts_per_day_min: 3, posts_per_day_max: 3 })
    vi.mocked(Math.random).mockClear()
    await planToday()
    expect(slots()).toEqual([])
    expect(Math.random).not.toHaveBeenCalled()
  })

  it('respects a legacy marker with no records', async () => {
    setSetting('last_planned_date', day)
    await planToday()
    expect(slots()).toEqual([])
    expect(Math.random).not.toHaveBeenCalled()
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual([])
  })

  it('fails closed on a settings SELECT error without redrawing a committed zero day', async () => {
    setSettings({ posts_per_day_min: 0, posts_per_day_max: 0 })
    await planToday()
    expect(getSettings().last_planned_date).toBe(day)
    const settings = db.prepare('SELECT * FROM settings ORDER BY key').all()
    const logs = db.prepare('SELECT * FROM activity_log').all()
    vi.mocked(Math.random).mockClear().mockReturnValue(0.999999)

    const failure = new Error('Synthetic settings SELECT failure')
    const prepare = vi.spyOn(db, 'prepare').mockImplementationOnce((sql) => {
      expect(sql).toBe('SELECT key, value FROM settings')
      throw failure
    })
    try {
      await expect(planToday()).rejects.toBe(failure)
      expect(prepare).toHaveBeenCalledTimes(1)
    } finally {
      prepare.mockRestore()
    }

    expect(db.inTransaction).toBe(false)
    expect(slots()).toEqual([])
    expect(db.prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(settings)
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual(logs)
    expect(Math.random).not.toHaveBeenCalled()

    await planToday()
    expect(slots()).toEqual([])
    expect(getSettings().last_planned_date).toBe(day)
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual(logs)
    expect(Math.random).not.toHaveBeenCalled()
  })

  it('retries a transient boot planning failure on the next generation tick without entering AI', async () => {
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2, last_planned_date: '2026-01-14' })
    const failure = new Error('Synthetic transient boot failure')
    const prepare = vi.spyOn(db, 'prepare').mockImplementationOnce((sql) => {
      expect(sql).toBe('SELECT key, value FROM settings')
      throw failure
    })
    try {
      await expect(planToday()).rejects.toBe(failure)
      expect(prepare).toHaveBeenCalledTimes(1)
    } finally {
      prepare.mockRestore()
    }
    expect(db.inTransaction).toBe(false)
    expect(getSettings().last_planned_date).toBe('2026-01-14')
    expect(slots()).toEqual([])
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual([])
    expect(Math.random).not.toHaveBeenCalled()

    // Keep the real generation guard armed: both slots are hours beyond its lead time.
    vi.setSystemTime(new Date(at(0, 10)))
    await generateDueSlots()
    expect(slots()).toEqual([9, 10].map((hour) => ({ scheduled_at: at(hour) })))
    expect(getSettings().last_planned_date).toBe(day)
    const posts = db.prepare('SELECT * FROM posts ORDER BY id').all()
    expect(posts).toEqual([9, 10].map((hour) => expect.objectContaining({
      type: 'post', status: 'draft', text: '', scheduled_at: at(hour),
      attempt_count: 0, generation_token: null,
    })))
    for (const slot of slots()) {
      expect(new Date(slot.scheduled_at).getTime()).toBeGreaterThan(Date.now() + PLAN_BUFFER_MINUTES * 60_000)
    }

    vi.mocked(Math.random).mockClear()
    vi.setSystemTime(new Date(at(0, 15)))
    await generateDueSlots()
    expect(db.prepare('SELECT * FROM posts ORDER BY id').all()).toEqual(posts)
    expect(Math.random).not.toHaveBeenCalled()
  })

  it('commits drafts once across repeated and concurrent calls', async () => {
    await Promise.all([planToday(), planToday(), planToday()])
    expect(slots()).toEqual([9, 10, 11].map((hour) => ({ scheduled_at: at(hour) })))
    expect(db.prepare('SELECT DISTINCT type, status, media_type FROM posts').all())
      .toEqual([{ type: 'post', status: 'draft', media_type: 'TEXT' }])
    const logs = db.prepare('SELECT * FROM activity_log').all()
    vi.mocked(Math.random).mockClear()
    await planToday()
    expect(Math.random).not.toHaveBeenCalled()
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual(logs)
  })

  it('rolls back every slot, log and marker on a mid-insert failure, then retries', async () => {
    setSetting('last_planned_date', '2026-01-14')
    seed({ scheduled: at(8) })
    const posts = db.prepare('SELECT * FROM posts').all()
    const logs = db.prepare('SELECT * FROM activity_log').all()
    db.exec(`CREATE TRIGGER fail_second_slot BEFORE INSERT ON posts
      WHEN NEW.text='' AND (SELECT COUNT(*) FROM posts WHERE text='')=1
      BEGIN SELECT RAISE(ABORT, 'synthetic slot failure'); END`)

    await expect(planToday()).rejects.toThrow('synthetic slot failure')
    expect(db.prepare('SELECT * FROM posts').all()).toEqual(posts)
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual(logs)
    expect(getSettings().last_planned_date).toBe('2026-01-14')
    expect(db.inTransaction).toBe(false)

    db.exec('DROP TRIGGER fail_second_slot')
    await planToday()
    expect(slots()).toHaveLength(2)
    expect(getSettings().last_planned_date).toBe(day)
  })

  it('draws under the transaction and writes the marker only after every slot', async () => {
    vi.mocked(Math.random).mockImplementation(() => {
      expect(db.inTransaction).toBe(true)
      expect(getSettings().last_planned_date).toBe('')
      return 0
    })
    db.exec(`CREATE TRIGGER require_completed_slots BEFORE INSERT ON settings
      WHEN NEW.key='last_planned_date' AND (SELECT COUNT(*) FROM posts WHERE text='')<>3
      BEGIN SELECT RAISE(ABORT, 'marker before slots'); END`)
    await planToday()
    expect(slots()).toHaveLength(3)
    expect(getSettings().last_planned_date).toBe(day)
  })

  it('rolls back all slots and logs if the final marker cannot be written', async () => {
    db.exec(`CREATE TRIGGER fail_marker BEFORE INSERT ON settings
      WHEN NEW.key='last_planned_date'
      BEGIN SELECT RAISE(ABORT, 'synthetic marker failure'); END`)
    await expect(planToday()).rejects.toThrow('synthetic marker failure')
    expect(slots()).toEqual([])
    expect(db.prepare('SELECT * FROM activity_log').all()).toEqual([])
    expect(getSettings().last_planned_date).toBe('')
  })
})

describe('daily cap and spacing', () => {
  it.each([0, 0.999999])('draws the inclusive configured bounds (random %s)', async (random) => {
    setSettings({ posts_per_day_min: 1, posts_per_day_max: 4 })
    vi.mocked(Math.random).mockReturnValue(random)
    await planToday()
    expect(slots()).toHaveLength(random === 0 ? 1 : 4)
  })

  it('counts scheduled and published timestamps once per post and uses actual time for spacing', async () => {
    seed({ status: 'published', scheduled: at(8), published: at(9, 30) })
    seed({ scheduled: at(12) })
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(10, 30) }])
  })

  it('counts failed schedules but excludes rejected posts, replies and self threads', async () => {
    seed({ status: 'failed', scheduled: at(9) })
    seed({ status: 'rejected', scheduled: at(10) })
    seed({ type: 'reply', scheduled: at(10) })
    seed({ type: 'self_thread', scheduled: at(11) })
    await planToday()
    expect(slots()).toEqual([10, 11].map((hour) => ({ scheduled_at: at(hour) })))
  })

  it('does not add posts when existing count already exceeds the current cap', async () => {
    for (const hour of [8, 10, 12]) seed({ scheduled: at(hour) })
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2 })
    await planToday()
    expect(slots()).toEqual([])
    expect(getSettings().last_planned_date).toBe(day)
  })

  it('never duplicates times even when the configured gap is zero', async () => {
    setSetting('min_gap_minutes', 0)
    seed({ scheduled: at(9) })
    await planToday()
    expect(slots()).toEqual([1, 2].map((minute) => ({ scheduled_at: at(9, minute) })))
  })

  it.each<Partial<Settings>>([
    { posts_per_day_min: 4, posts_per_day_max: 2 },
    { posts_per_day_max: 11 },
    { posts_per_day_min: -1 },
    { posts_per_day_min: 1.5 },
    { active_hours_start: 22, active_hours_end: 22 },
    { active_hours_end: 25 },
    { min_gap_minutes: 721 },
  ])('rejects invalid bounded settings without committing: %j', async (patch) => {
    setSettings(patch)
    await expect(planToday()).rejects.toThrow('하루 게시 계획 설정이 올바르지 않습니다.')
    expect(slots()).toEqual([])
    expect(getSettings().last_planned_date).toBe('')
    expect(Math.random).not.toHaveBeenCalled()
  })
})

describe('random underfill fallback', () => {
  beforeEach(() => {
    vi.mocked(Math.random).mockReturnValue(0.5)
    setSettings({
      posts_per_day_min: 2,
      posts_per_day_max: 2,
      active_hours_start: 8,
      active_hours_end: 9,
      min_gap_minutes: 59,
    })
  })

  it('replaces the interior draw with both feasible endpoints', async () => {
    await planToday()
    expect(slots()).toEqual([at(8), at(8, 59)].map((scheduled_at) => ({ scheduled_at })))
    expect(console.warn).not.toHaveBeenCalled()
    expect(getSettings().last_planned_date).toBe(day)
  })

  it('recomputes around fixed taken intervals without rounding or moving reservations', async () => {
    setSettings({ posts_per_day_min: 6, posts_per_day_max: 6, active_hours_end: 13 })
    seed({ scheduled: toIso(new Date(new Date(at(9)).getTime() + 30_000)) })
    seed({ scheduled: at(12, 59) })
    const reservations = db.prepare("SELECT * FROM posts WHERE text<>'' ORDER BY id").all()

    await planToday()

    expect(slots()).toEqual([at(8), at(10), at(10, 59), at(11, 58)]
      .map((scheduled_at) => ({ scheduled_at })))
    expect(db.prepare("SELECT * FROM posts WHERE text<>'' ORDER BY id").all()).toEqual(reservations)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('commits the earliest maximal partial plan when the target truly cannot fit', async () => {
    setSettings({ posts_per_day_min: 3, posts_per_day_max: 3 })
    await planToday()
    expect(slots()).toEqual([at(8), at(8, 59)].map((scheduled_at) => ({ scheduled_at })))
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(getSettings().last_planned_date).toBe(day)
    const posts = db.prepare('SELECT * FROM posts ORDER BY id').all()
    const logs = db.prepare('SELECT * FROM activity_log ORDER BY id').all()

    setSetting('min_gap_minutes', 0)
    vi.mocked(Math.random).mockClear()
    await planToday()
    expect(db.prepare('SELECT * FROM posts ORDER BY id').all()).toEqual(posts)
    expect(db.prepare('SELECT * FROM activity_log ORDER BY id').all()).toEqual(logs)
    expect(Math.random).not.toHaveBeenCalled()
  })

  it('restarts at the earliest free minute without duplicates when the gap is zero', async () => {
    setSettings({ posts_per_day_min: 4, posts_per_day_max: 4, min_gap_minutes: 0 })
    seed({ scheduled: at(8) })
    await planToday()
    expect(slots()).toEqual([1, 2, 3].map((minute) => ({ scheduled_at: at(8, minute) })))
    const times = db.prepare('SELECT scheduled_at FROM posts').all()
      .map((row) => (row as { scheduled_at: string }).scheduled_at)
    expect(new Set(times).size).toBe(4)
    expect(console.warn).not.toHaveBeenCalled()
  })
})

describe('KST and activity boundaries', () => {
  it.each([
    '2026-01-14T15:00:00Z',
    '2026-01-14T15:00:00.000Z',
    '2026-01-14T15:00:00.001Z',
    '2026-01-14 15:00:00',
    '2026-01-15T00:00:00.000+09:00',
    '2026-01-14T10:00:00.000-05:00',
  ])('counts scheduled and published posts at KST midnight in format %s', async (timestamp) => {
    setSetting('min_gap_minutes', 0)
    seed({ scheduled: timestamp })
    seed({ status: 'published', published: timestamp })
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(9) }])
  })

  it.each([
    '2026-01-15T15:00:00Z',
    '2026-01-15T15:00:00.000Z',
    '2026-01-15 15:00:00',
    '2026-01-16T00:00:00.000+09:00',
    '2026-01-15T10:00:00.000-05:00',
  ])('excludes next KST midnight from both counts and spacing in format %s', async (timestamp) => {
    setSettings({ posts_per_day_min: 1, posts_per_day_max: 1, active_hours_end: 24, min_gap_minutes: 90 })
    vi.setSystemTime(new Date(at(22)))
    vi.mocked(Math.random).mockReturnValue(0.999999)
    seed({ scheduled: timestamp })
    seed({ status: 'published', published: timestamp })
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(23, 59) }])
  })

  it.each([
    ['2026-01-14T14:05:00Z', 35],
    ['2026-01-14T14:05:00.000Z', 35],
    ['2026-01-14T14:05:00.001Z', 36],
    ['2026-01-14 14:05:00.001', 36],
    ['2026-01-14T23:05:00.001+09:00', 36],
    ['2026-01-14T09:05:00.001-05:00', 36],
    ['2026-01-14T14:04:59.999Z', 35],
  ])('respects the previous-day gap boundary for %s', async (published, minute) => {
    setSettings({ posts_per_day_min: 1, posts_per_day_max: 1, active_hours_start: 0, min_gap_minutes: 90 })
    seed({ status: 'published', published })
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(0, minute) }])
  })

  it('excludes the closing minute, including midnight at hour 24', async () => {
    setSettings({ posts_per_day_min: 1, posts_per_day_max: 1, active_hours_end: 24 })
    vi.mocked(Math.random).mockReturnValue(0.999999)
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(23, 59) }])
    expect(seoulDateKey(new Date(slots()[0].scheduled_at))).toBe(day)
  })

  it('commits only the slots that fit before closing, without later topping up', async () => {
    vi.setSystemTime(new Date(at(21, 29)))
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(21, 59) }])
    expect(getSettings().last_planned_date).toBe(day)
    setSetting('min_gap_minutes', 0)
    await planToday()
    expect(slots()).toHaveLength(1)
  })

  it('does not schedule at closing or catch up an exhausted window', async () => {
    vi.setSystemTime(new Date(at(21, 30)))
    await planToday()
    expect(slots()).toEqual([])
    expect(getSettings().last_planned_date).toBe(day)
    vi.setSystemTime(new Date(at(23)))
    await planToday()
    expect(slots()).toEqual([])
  })

  it('late boot plans only today and preserves a full 30 minute lead including seconds', async () => {
    expect(PLAN_BUFFER_MINUTES).toBe(GENERATION_WINDOW.leadMinutes)
    setSetting('last_planned_date', '2026-01-01')
    vi.setSystemTime(new Date('2026-01-15T09:00:30.500Z')) // KST 18:00:30.500
    await planToday()
    expect(slots()).toEqual([18, 19, 20].map((hour) => ({ scheduled_at: at(hour, 31) })))
    expect(getSettings().last_planned_date).toBe(day)
  })

  it('starts a new draw at KST midnight, not UTC midnight', async () => {
    setSettings({ posts_per_day_min: 1, posts_per_day_max: 1, active_hours_start: 0, active_hours_end: 24 })
    vi.setSystemTime(new Date('2026-01-15T14:59:59.999Z'))
    await planToday()
    expect(slots()).toEqual([])
    expect(getSettings().last_planned_date).toBe(day)
    vi.setSystemTime(new Date('2026-01-15T15:00:00.000Z'))
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(0, 30, '2026-01-16') }])
    expect(getSettings().last_planned_date).toBe('2026-01-16')
    vi.mocked(Math.random).mockClear()
    vi.setSystemTime(new Date('2026-01-16T00:00:00.000Z'))
    await planToday()
    expect(Math.random).not.toHaveBeenCalled()
  })

  it('respects current reservations and the previous day latest publication with seconds', async () => {
    setSettings({ active_hours_start: 0, active_hours_end: 6, min_gap_minutes: 90 })
    seed({ status: 'published', published: '2026-01-14T14:50:30Z' }) // Yesterday 23:50:30 KST
    seed({ scheduled: at(2, 30) })
    await planToday()
    // First free minute is 01:21, but that conflicts with the existing 02:30 slot.
    expect(slots()).toEqual([at(4), at(5, 30)].map((scheduled_at) => ({ scheduled_at })))
    expect(getSettings().last_planned_date).toBe(day)
  })

  it('retains cross-midnight gap without counting yesterday toward today', async () => {
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2, active_hours_start: 0, active_hours_end: 4, min_gap_minutes: 90 })
    seed({ status: 'published', scheduled: at(23, 45, '2026-01-14'), published: '2026-01-14T14:50:30Z' })
    await planToday()
    expect(slots()).toEqual([at(1, 21), at(2, 51)].map((scheduled_at) => ({ scheduled_at })))
  })

  it('counts a post published today but scheduled yesterday, and excludes next midnight', async () => {
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2 })
    seed({ status: 'published', scheduled: at(23, 30, '2026-01-14'), published: at(0) })
    seed({ scheduled: at(0, 0, '2026-01-16') })
    await planToday()
    expect(slots()).toEqual([{ scheduled_at: at(9) }])
  })
})

describe('evening slot (2026-11-19)', () => {
  const kstMinute = (iso: string) => { const d = new Date(new Date(iso).getTime() + 9 * 3_600_000); return d.getUTCHours() * 60 + d.getUTCMinutes() }
  const planned = () => (db.prepare("SELECT scheduled_at FROM posts WHERE type='post' ORDER BY scheduled_at").all() as { scheduled_at: string }[]).map((r) => kstMinute(r.scheduled_at))

  it('puts one normal post between 20:00 and 22:30 and the rest anywhere in the day', async () => {
    setSettings({ evening_slot: true, active_hours_start: 7, active_hours_end: 24 })
    await planToday()
    const minutes = planned()
    expect(minutes).toHaveLength(3)
    expect(minutes.filter((m) => m >= 20 * 60 && m <= 22 * 60 + 30)).toHaveLength(1)
  })

  it('does not add a second evening post when one is already scheduled there', async () => {
    setSettings({ evening_slot: true, active_hours_start: 7, active_hours_end: 24 })
    const result = createDraft({ type: 'post', text: 'Synthetic', media_type: 'TEXT', scheduled_at: at(21, 0) }, { forceStatus: 'pending' })
    if (!result.ok) throw new Error(result.error)
    await planToday()
    // Math.random 이 0 이라 나머지는 아침부터 놓인다
    expect(planned().filter((m) => m >= 20 * 60 && m <= 22 * 60 + 30)).toHaveLength(1)
  })
})

describe('spread normal slots (2026-11-22)', () => {
  const kstMinute = (iso: string) => { const d = new Date(new Date(iso).getTime() + 9 * 3_600_000); return d.getUTCHours() * 60 + d.getUTCMinutes() }
  const planned = () => slots().map((r) => kstMinute(r.scheduled_at))
  const hm = (hour: number, minute = 0) => hour * 60 + minute

  beforeEach(() => setSettings({ spread_slots: true }))

  it.each([0, 0.5, 0.999999])('puts one slot in each equal part of the day (random %s)', async (random) => {
    vi.mocked(Math.random).mockReturnValue(random)
    await planToday()
    // 09:00~21:59 를 세 구간(260분씩)으로 — 09:00~13:19, 13:20~17:39, 17:40~21:59
    const minutes = planned()
    expect(minutes).toHaveLength(3)
    expect(minutes[0]).toBeGreaterThanOrEqual(hm(9))
    expect(minutes[0]).toBeLessThan(hm(13, 20))
    expect(minutes[1]).toBeGreaterThanOrEqual(hm(13, 20))
    expect(minutes[1]).toBeLessThan(hm(17, 40))
    expect(minutes[2]).toBeGreaterThanOrEqual(hm(17, 40))
    expect(minutes[2]).toBeLessThanOrEqual(hm(21, 59))
  })

  it('fills the empty parts between fixed posts instead of crowding the evening (the 2026-11-22 day)', async () => {
    setSettings({ posts_per_day_min: 5, posts_per_day_max: 5, active_hours_start: 7, active_hours_end: 24, evening_slot: true })
    seed({ scheduled: at(12, 5) })
    seed({ scheduled: at(20, 49) })
    vi.mocked(Math.random).mockReturnValue(0.999999)
    await planToday()
    // 07:00~22:30 을 다섯 구간(약 186분씩)으로 — 12:05 와 20:49 가 둘을 차지하고 나머지 셋에 하나씩
    const minutes = planned()
    expect(minutes).toHaveLength(3)
    expect(minutes[0]).toBeLessThan(hm(10, 7))
    expect(minutes[1]).toBeGreaterThanOrEqual(hm(13, 12))
    expect(minutes[1]).toBeLessThan(hm(16, 19))
    expect(minutes[2]).toBeGreaterThanOrEqual(hm(16, 19))
    expect(minutes[2]).toBeLessThan(hm(19, 25))
  })

  it('does not plan normal posts after 22:30 while earlier time fits', async () => {
    setSettings({ posts_per_day_min: 1, posts_per_day_max: 1, active_hours_start: 7, active_hours_end: 24 })
    vi.mocked(Math.random).mockReturnValue(0.999999)
    await planToday()
    expect(planned()).toEqual([hm(22, 30)])
  })

  it('still uses the late window when nothing fits before 22:30', async () => {
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2, active_hours_start: 7, active_hours_end: 24 })
    vi.setSystemTime(new Date(at(21, 30))) // 첫 자리는 22:00 부터
    await planToday()
    expect(planned()).toEqual([hm(22), hm(23)])
  })

  it('keeps the minimum gap from fixed posts at a part boundary', async () => {
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2 })
    seed({ scheduled: at(15, 30) })
    vi.mocked(Math.random).mockReturnValue(0)
    await planToday()
    const minutes = planned()
    expect(minutes).toHaveLength(1)
    expect(Math.abs(minutes[0] - hm(15, 30))).toBeGreaterThanOrEqual(60)
  })
})

describe("photo, crew and question posts as 'N days, M posts' (2026-11-28)", () => {
  const plans = () => (db.prepare("SELECT kind, slot_plan FROM posts WHERE type='post' AND text='' ORDER BY scheduled_at").all() as { kind: string | null; slot_plan: string | null }[])
  const published = (fields: Record<string, unknown>, daysAgo: number) => {
    const at = new Date(seoulToUtc(day, 12, 0).getTime() - daysAgo * 86_400_000).toISOString()
    const keys = ['type', 'status', 'text', 'published_at', ...Object.keys(fields)]
    db.prepare(`INSERT INTO posts(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run('post', 'published', 'Synthetic', at, ...Object.values(fields))
  }

  it('spreads a share evenly over the day so photo and text posts take turns', () => {
    expect(spreadPick(2, 1)).toEqual([1])
    expect(spreadPick(3, 2)).toEqual([0, 2])
    expect(spreadPick(4, 2)).toEqual([1, 3])
    expect(spreadPick(3, 0)).toEqual([])
    expect(spreadPick(2, 5)).toEqual([0, 1])
  })

  it('works out the share the same way as coupang posts', () => {
    // 2일에 3개 → 2·1·2·1, 7일에 3개 → 하루 많아야 1개
    expect(nDayShare({ everyDays: 2, count: 3, pastByDay: [0, 0], today: 0, max: 5 })).toBe(2)
    expect(nDayShare({ everyDays: 2, count: 3, pastByDay: [0, 2], today: 0, max: 5 })).toBe(1)
    expect(nDayShare({ everyDays: 7, count: 3, pastByDay: [0, 1, 0, 0, 0, 0, 0], today: 0, max: 5 })).toBe(0)
    expect(nDayShare({ everyDays: 1, count: 3, pastByDay: [0], today: 0, max: 2 })).toBe(2)
    expect(nDayShare({ everyDays: 0, count: 3, pastByDay: [], today: 0, max: 2 })).toBe(0)
  })

  it('marks photo, crew and question slots at planning time without overlapping crew with photo or question', async () => {
    setSettings({ media_every_days: 2, media_count: 3, crew_every_days: 1, crew_count: 1, question_every_days: 1, question_count: 1 })
    await planToday()
    const flags = plans().map((p) => JSON.parse(p.slot_plan ?? 'null') as string[])
    // 3자리 중 사진 2개는 [0, 2], 승무원은 사진 아닌 자리, 질문은 승무원 아닌 자리
    expect(flags.map((f) => f.includes('photo'))).toEqual([true, false, true])
    expect(flags.map((f) => f.includes('crew'))).toEqual([false, true, false])
    expect(flags.filter((f) => f.includes('question'))).toHaveLength(1)
    expect(flags.every((f) => !(f.includes('crew') && f.includes('question')))).toBe(true)
  })

  it('counts the photo posts of the last days, so a day after two gets only one', async () => {
    setSettings({ media_every_days: 2, media_count: 3, crew_every_days: 0, question_every_days: 0 })
    published({ media_type: 'IMAGE' }, 1)
    published({ media_type: 'IMAGE' }, 1)
    published({ media_type: 'IMAGE', kind: 'shari' }, 1) // 스하리 사진은 세지 않는다
    await planToday()
    expect(plans().filter((p) => p.slot_plan?.includes('photo'))).toHaveLength(1)
  })

  it('leaves every flag off when switched off, and does not mark coupang, shari or cabin slots', async () => {
    setSettings({ media_every_days: 0, crew_every_days: 0, question_every_days: 0, coupang_every_days: 1, coupang_count: 1 })
    await planToday()
    const rows = plans()
    expect(rows.filter((r) => r.kind === 'coupang')).toEqual([{ kind: 'coupang', slot_plan: null }])
    expect(rows.filter((r) => r.kind === null).every((r) => r.slot_plan === '[]')).toBe(true)
  })
})
