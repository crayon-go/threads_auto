import { describe, expect, it, vi } from 'vitest'
import { db } from './setup'

// 검사 자체(Claude)는 부르지 않는다 — 언제 도는지만 본다
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => false }))

const { dailyCapReached } = await import('@/lib/scheduler/jobs')
const { absorbTodaySlot } = await import('@/lib/services/stale-refresh')
const { setSettings } = await import('@/lib/settings')
const { getPost } = await import('@/lib/services/queue')

// 가짜 시각 2026-01-15T12:00Z = 한국 21:00
const post = (status: string, over: { kind?: string | null; at?: string; text?: string } = {}) =>
  Number(db.prepare(`INSERT INTO posts (type, status, text, kind, scheduled_at, published_at) VALUES ('post', ?, ?, ?, ?, ?)`)
    .run(status, over.text ?? (status === 'draft' ? '' : '글'), over.kind ?? null,
      status === 'published' ? null : over.at ?? null, status === 'published' ? over.at ?? '2026-01-15T03:00:00Z' : null).lastInsertRowid)

describe('하루 상한과 넘어온 글 (#546)', () => {
  it('does not write a slot once the day already has as many posts as the cap — published or approved to go', () => {
    // 쿠팡글 하루 몫은 상한에 따로 더해진다 (2026-12-13) — 여기서는 일상글만
    setSettings({ posts_per_day_max: 3, coupang_every_days: 0 })
    const slot = { id: post('draft', { at: '2026-01-15T12:45:00Z' }), scheduled_at: '2026-01-15T12:45:00Z' }
    post('published')
    post('published')
    expect(dailyCapReached(slot)).toBeNull()
    post('approved', { at: '2026-01-15T12:30:00Z' })
    expect(dailyCapReached(slot)).toContain('상한(3개)')
    // 어제 올린 글은 오늘 상한에 들지 않는다
    setSettings({ posts_per_day_max: 4 })
    post('published', { at: '2026-01-14T03:00:00Z' })
    expect(dailyCapReached(slot)).toBeNull()
  })

  it('lets a post carried over from yesterday take one of today\'s unwritten slots of the same kind', () => {
    const normal = post('draft', { at: '2026-01-15T13:00:00Z' })
    const coupang = post('draft', { kind: 'coupang', at: '2026-01-15T13:30:00Z' })
    const written = post('approved', { at: '2026-01-15T12:30:00Z' })
    const past = post('draft', { at: '2026-01-15T11:00:00Z' })

    expect(absorbTodaySlot({ id: 999, kind: 'coupang' })).toBe(coupang)
    expect(getPost(coupang)).toMatchObject({ status: 'rejected', error: expect.stringContaining('#999') })
    // 같은 종류가 없으면 일반글 자리, 이미 쓴 글·지난 자리는 건드리지 않는다
    expect(absorbTodaySlot({ id: 998, kind: 'legacy' })).toBe(normal)
    expect(absorbTodaySlot({ id: 997, kind: null })).toBeNull()
    expect(getPost(written)!.status).toBe('approved')
    expect(getPost(past)!.status).toBe('draft')
  })
})

describe('사진 자동 검사 시각', () => {
  it('runs once a day after the chosen time, catches up when the Mac slept through it, and stays off when switched off', async () => {
    const { screenMediaIfDue } = await import('@/lib/scheduler/jobs')
    const { nextScreenRun } = await import('@/lib/scheduler/screen-schedule')
    const { getSettings } = await import('@/lib/settings')
    // 가짜 시각 2026-01-15T12:00Z = 한국 21:00. 검사 시각 22:00 이면 아직
    setSettings({ media_screen_auto: true, media_screen_time: '22:00', media_screen_last_date: '' })
    expect(await screenMediaIfDue()).toBe(false)
    expect(nextScreenRun().toISOString()).toBe('2026-01-15T13:00:00.000Z')
    // 03:40 은 이미 지났다 — 자는 동안 지나갔어도 지금 한 번 돈다, 그리고 오늘은 다시 안 돈다
    setSettings({ media_screen_time: '03:40' })
    expect(await screenMediaIfDue()).toBe(true)
    expect(getSettings().media_screen_last_date).toBe('2026-01-15')
    expect(await screenMediaIfDue()).toBe(false)
    expect(nextScreenRun().toISOString()).toBe('2026-01-15T18:40:00.000Z')
    // 끄면 돌지 않는다
    setSettings({ media_screen_auto: false, media_screen_last_date: '' })
    expect(await screenMediaIfDue()).toBe(false)
  })
})
