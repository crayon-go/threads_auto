import { describe, expect, it, vi } from 'vitest'
import { db } from './setup'

vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const { isUniformPhoto, nextMilestone, shariSeries, shariTag, UNIFORM_CATEGORIES } = await import('@/lib/services/shari-series')
const { PERSON_GROUPS } = await import('../src/lib/media/categories')
const { planToday } = await import('@/lib/scheduler/planner')
const { setSettings } = await import('@/lib/settings')

const minuteOf = (iso: string) => {
  const d = new Date(new Date(iso).getTime() + 9 * 3_600_000)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

describe('스하리 프로젝트 series', () => {
  it('aims for the next thousand followers and tags the post the way Threads users do', () => {
    expect([nextMilestone(529), nextMilestone(999), nextMilestone(1000), nextMilestone(2350), nextMilestone(null)]).toEqual([1000, 1000, 2000, 3000, 1000])
    expect(shariTag(1000)).toBe('스하리 1000명 프로젝트')
    db.prepare('INSERT INTO metrics_snapshots(followers_count) VALUES (525)').run()
    const s = shariSeries()
    expect(s).toMatchObject({ followers: 525, target: 1000, tag: '스하리 1000명 프로젝트' })
    expect(s.instruction).toContain('지금 팔로워는 520명대, 목표는 1000명이다 (475명 남음)')
    expect(s.instruction).toContain('리포스트를 약속하지 않는다')
  })

  it('shows recent series posts so the same frame is not repeated', () => {
    db.prepare("INSERT INTO posts(type,status,text,kind) VALUES ('post','published','드디어 500명 넘었다 스하리 남겨줘','shari')").run()
    expect(shariSeries().instruction).toContain('1. 드디어 500명 넘었다 스하리 남겨줘')
  })

  it('places M posts over N days, counting the days before', async () => {
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    const plan = async (settings: Record<string, number>) => {
      db.prepare("DELETE FROM posts WHERE text=''").run()
      setSettings({ posts_per_day_min: 5, posts_per_day_max: 5, active_hours_start: 8, active_hours_end: 23, min_gap_minutes: 60,
        coupang_every_days: 0, cabin_every_days: 0, last_planned_date: '', ...settings })
      await planToday()
      return db.prepare("SELECT COUNT(*) FROM posts WHERE kind='shari' AND text=''").pluck().get()
    }
    expect(await plan({ shari_every_days: 0, shari_count: 1 })).toBe(0)
    expect(await plan({ shari_every_days: 1, shari_count: 2 })).toBe(2)
    db.prepare("INSERT INTO posts(type,status,text,kind,published_at) VALUES ('post','published','어제 스하리','shari','2026-01-14T03:00:00Z')").run()
    // 2일에 1개 — 어제 올렸으니 오늘은 쉰다. 2일에 3개 — 이틀 몫 3개 중 어제 1개, 오늘 2개
    expect(await plan({ shari_every_days: 2, shari_count: 1 })).toBe(0)
    expect(await plan({ shari_every_days: 2, shari_count: 3 })).toBe(2)
  })

  it('puts one series slot at lunch or in the evening in the daily plan', async () => {
    // 2026-01-15 목요일 00:05 KST
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 4, posts_per_day_max: 4, active_hours_start: 8, active_hours_end: 23, min_gap_minutes: 60,
      coupang_every_days: 0, shari_every_days: 2, cabin_every_days: 0, last_planned_date: '' })
    await planToday()
    const rows = db.prepare("SELECT kind, scheduled_at FROM posts WHERE type='post' ORDER BY scheduled_at").all() as { kind: string | null; scheduled_at: string }[]
    expect(rows).toHaveLength(4)
    const series = rows.filter((r) => r.kind === 'shari')
    expect(series).toHaveLength(1)
    const m = minuteOf(series[0].scheduled_at)
    expect((m >= 11 * 60 + 30 && m < 12 * 60 + 40) || (m >= 19 * 60 + 30 && m < 21 * 60 + 30) || (m >= 8 * 60 + 10 && m < 9 * 60 + 10)).toBe(true)
  })
})

describe('uniform photos on shari posts (2026-11-27)', () => {
  it('counts the work and uniform selfie person categories as uniform photos, matching the person menu groups', () => {
    expect([...UNIFORM_CATEGORIES].sort()).toEqual(PERSON_GROUPS.filter((g) => g.key === 'work' || g.key === 'uniform').flatMap((g) => g.children).sort())
    expect(isUniformPhoto({ subject: 'person', category: 'crew_cabin' })).toBe(true)
    expect(isUniformPhoto({ subject: 'person', category: 'uniform_portrait' })).toBe(true)
    expect(isUniformPhoto({ subject: 'person', category: 'casual_selfie' })).toBe(false)
    expect(isUniformPhoto({ subject: 'person', category: 'layover_hotel' })).toBe(false)
    expect(isUniformPhoto({ subject: 'scene', category: 'crew_cabin' })).toBe(false)
  })

  it('keeps the post about shari and mentions the photo in a line only when one goes with it', () => {
    expect(shariSeries({ photo: true }).instruction).toContain('사진 설명을 길게 하지 않고, 한 줄 정도로만 엮는다')
    expect(shariSeries().instruction).not.toContain('## 사진')
  })
})
