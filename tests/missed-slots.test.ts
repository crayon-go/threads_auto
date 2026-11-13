import { describe, expect, it } from 'vitest'
import { db } from './setup'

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
    setSettings({ posts_per_day_max: 3 })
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
    expect(absorbTodaySlot({ id: 998, kind: 'shari' })).toBe(normal)
    expect(absorbTodaySlot({ id: 997, kind: null })).toBeNull()
    expect(getPost(written)!.status).toBe('approved')
    expect(getPost(past)!.status).toBe('draft')
  })
})
