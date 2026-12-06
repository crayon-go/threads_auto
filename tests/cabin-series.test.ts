import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CABIN_TOPICS, cabinSeries, cabinTopicsLeft, unusedCabinTopics } from '../src/lib/services/cabin-series'
import { planToday } from '@/lib/scheduler/planner'
import { getSettings, setSettings } from '@/lib/settings'
import { db } from './setup'

const dayStart = Date.parse('2026-01-14T15:00:00Z') // 2026-01-15 00:00 KST
const post = (kind: string | null, text: string, daysAgo = 0, status = 'published') =>
  Number(db.prepare("INSERT INTO posts(type,status,text,kind,published_at) VALUES ('post',?,?,?,?)")
    .run(status, text, kind, new Date(dayStart - daysAgo * 86_400_000 + 3_600_000).toISOString()).lastInsertRowid)

beforeEach(() => setSettings({ cabin_every_days: 2, cabin_series_log: '' }))

describe('cabin TMI series (2026-11-19)', () => {
  it('has distinct, checkable topics and no security procedures', () => {
    expect(new Set(CABIN_TOPICS.map((t) => t.key)).size).toBe(CABIN_TOPICS.length)
    expect(CABIN_TOPICS.length).toBeGreaterThanOrEqual(20)
    for (const t of CABIN_TOPICS) expect(t.fact).not.toMatch(/보안|조종실\s*문|비밀번호/)
  })

  it('uses behind-the-curtain topics before passenger trivia and bans invented customer scenes (2026-11-22)', () => {
    const keys = CABIN_TOPICS.map((t) => t.key)
    // 창문 구멍·창문 덮개 같은 승객 상식은 커튼 뒤 소재를 다 쓴 뒤에 온다
    for (const passenger of ['window_hole', 'window_shade', 'food_taste', 'oxygen_mask']) {
      expect(keys.indexOf(passenger)).toBeGreaterThan(keys.indexOf('door_mode'))
    }
    expect(keys.slice(0, 3)).toEqual(['crew_shoes', 'crew_rotation', 'meal_reheat'])
    const { instruction } = cabinSeries(post('cabin', ''))!
    expect(instruction).not.toContain('내가 타던 비행기')
    expect(instruction).toContain('손님·동료가 나오는 장면이나 대화를 지어내지 않는다')
  })

  it('picks topics in order, keeps the same topic when a post is regenerated, and never repeats one', () => {
    const a = post('cabin', '')
    const first = cabinSeries(a)!
    expect(first.instruction).toContain(CABIN_TOPICS[0].fact)
    expect(first.tag).toBe('승무원')
    expect(cabinSeries(a)!.instruction).toBe(first.instruction)
    const second = cabinSeries(post('cabin', ''))!
    expect(second.instruction).toContain(CABIN_TOPICS[1].fact)
    expect(unusedCabinTopics()).toHaveLength(CABIN_TOPICS.length - 2)
  })

  it('skips a topic an ordinary crew post already covered', () => {
    post(null, '비행기 화장실 문에\n재떨이 붙어 있는 거 본 적 있어?')
    expect(unusedCabinTopics().some((t) => t.key === 'ashtray')).toBe(false)
    // 지운 글은 쓴 것으로 치지 않는다
    post(null, '구명조끼는 기내에서 부풀리면 안 돼', 0, 'rejected')
    expect(unusedCabinTopics().some((t) => t.key === 'life_vest')).toBe(true)
  })

  it('counts the topics left and rests when they run out', async () => {
    expect(cabinTopicsLeft()).toBe(CABIN_TOPICS.length)
    setSettings({ cabin_series_log: JSON.stringify(CABIN_TOPICS.map((t, i) => ({ post: 1000 + i, key: t.key }))) })
    expect(cabinTopicsLeft()).toBe(0)
    expect(cabinSeries(post('cabin', ''))).toBeNull()
    // 소재가 없으면 'N일에 M개' 몫이 있어도 자리를 만들지 않는다
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 3, posts_per_day_max: 3, active_hours_start: 7, active_hours_end: 24, min_gap_minutes: 60,
      coupang_every_days: 0, shari_every_days: 0, cabin_every_days: 1, cabin_count: 2, last_planned_date: '' })
    await planToday()
    expect(db.prepare("SELECT COUNT(*) FROM posts WHERE kind='cabin' AND scheduled_at IS NOT NULL").pluck().get()).toBe(0)
  })

  it('places M series slots over N days — the evening slot first, the rest spread over the day', async () => {
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 4, posts_per_day_max: 4, active_hours_start: 7, active_hours_end: 24, min_gap_minutes: 60,
      coupang_every_days: 0, shari_every_days: 0, cabin_every_days: 2, cabin_count: 3, evening_slot: true, last_planned_date: '' })
    await planToday()
    // 2일에 3개 — 첫날 ceil(3/2)=2개
    const rows = db.prepare("SELECT kind, scheduled_at FROM posts WHERE type='post' AND scheduled_at IS NOT NULL ORDER BY scheduled_at").all() as { kind: string | null; scheduled_at: string }[]
    expect(rows).toHaveLength(4)
    const cabin = rows.filter((r) => r.kind === 'cabin').map((r) => {
      const kst = new Date(new Date(r.scheduled_at).getTime() + 9 * 3_600_000)
      return kst.getUTCHours() * 60 + kst.getUTCMinutes()
    })
    expect(cabin).toHaveLength(2)
    expect(cabin.some((m) => m >= 20 * 60 && m <= 22 * 60 + 30)).toBe(true)
  })

  it('takes the evening slot of the day plan as a text-only series post', async () => {
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 3, posts_per_day_max: 3, active_hours_start: 7, active_hours_end: 24, min_gap_minutes: 60,
      coupang_every_days: 0, shari_every_days: 0, evening_slot: true, last_planned_date: '' })
    await planToday()
    const rows = db.prepare("SELECT kind, scheduled_at FROM posts WHERE type='post' AND scheduled_at IS NOT NULL ORDER BY scheduled_at").all() as { kind: string | null; scheduled_at: string }[]
    expect(rows.filter((r) => r.kind === 'cabin')).toHaveLength(1)
    const kst = new Date(new Date(rows.find((r) => r.kind === 'cabin')!.scheduled_at).getTime() + 9 * 3_600_000)
    const minute = kst.getUTCHours() * 60 + kst.getUTCMinutes()
    expect(minute).toBeGreaterThanOrEqual(20 * 60)
    expect(minute).toBeLessThanOrEqual(22 * 60 + 30)
    expect(getSettings().cabin_every_days).toBe(2)
  })
})
