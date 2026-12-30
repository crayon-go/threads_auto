import { beforeEach, expect, it, vi } from 'vitest'
import { recentPostTopics, recentScenes, usedSceneLines } from '../src/lib/services/recent-post-topics'
import { planTopicBriefs } from '../src/lib/services/topic-planner'
import { pickCoupangProduct } from '../src/lib/coupang/picker'
import { generateDraftText } from '../src/lib/services/content-generator'
import type { CoupangClient } from '../src/lib/coupang/partners'
import { db } from './setup'

/** 2026-12-30: 일상글과 쿠팡글이 서로를 못 봐서 '맥주 캔 소리' 장면이 네 번 나왔다 */
const ai = vi.hoisted(() => vi.fn())
vi.mock('@/lib/clients/claude', () => ({ ClaudeNotConfiguredError: class extends Error {}, isClaudeConfigured: () => true,
  generateStructured: ai, withRetry: (fn: () => unknown) => fn() }))

// setup.ts 가 테스트마다 시계를 고정한다 — 부를 때 읽는다
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

function add(text: string, opts: { kind?: 'coupang'; days?: number; status?: string; point?: string } = {}): number {
  const at = daysAgo(opts.days ?? 1)
  return Number(db.prepare(`INSERT INTO posts(type,status,text,point,kind,generated_by,created_at,published_at)
    VALUES ('post',?,?,?,?,'ai',?,?)`).run(opts.status ?? 'published', text, opts.point ?? null, opts.kind ?? null, at, at).lastInsertRowid)
}

beforeEach(() => {
  db.prepare('DELETE FROM posts').run()
  db.prepare("DELETE FROM settings WHERE key='persona_since'").run()
  ai.mockReset().mockRejectedValue(new Error('stop'))
})

it('shows daily and Coupang posts together, newest first, without rejected or empty slots', () => {
  add('일상 장면', { days: 3 })
  add('쿠팡 장면', { days: 2, kind: 'coupang' })
  add('지운 글', { status: 'rejected' })
  add('', { status: 'draft' })
  expect(recentScenes()).toEqual(['쿠팡 장면', '일상 장면'])
  expect(recentScenes(-1, { kind: 'coupang' })).toEqual(['쿠팡 장면'])
  // 말투·이모지·중복 검사에 쓰는 목록은 그대로 일상글만 본다
  expect(recentPostTopics(20).map((p) => p.text)).toEqual(['일상 장면'])
})

it('covers two weeks even when more than 20 posts went up, and keeps the last 20 when posting was sparse', () => {
  for (let i = 0; i < 30; i++) add(`글 ${i}`, { days: 1 + i * 0.4 })
  expect(recentScenes()).toHaveLength(30)
  db.prepare('DELETE FROM posts').run()
  for (let i = 0; i < 25; i++) add(`옛 글 ${i}`, { days: 20 + i })
  expect(recentScenes()).toHaveLength(20)
})

it('leaves out the post being rewritten and shortens long ones but keeps how they end', () => {
  const id = add('지금 다시 쓰는 글')
  add(`${'가'.repeat(300)}끝맺음`, { days: 2 })
  const [scene, ...rest] = recentScenes(id)
  expect(rest).toEqual([])
  expect([...scene].length).toBeLessThan(200)
  expect(scene.endsWith('끝맺음')).toBe(true)
})

it('adds nothing to the prompt when there is no history', () => {
  expect(usedSceneLines([])).toEqual([])
})

it('gives the daily writer the scenes used in Coupang posts', async () => {
  add('맥주 캔을 수건으로 감싸서 땄어요', { kind: 'coupang', days: 13 })
  await expect(generateDraftText({})).rejects.toThrow('stop')
  const prompt = ai.mock.calls[0][0] as string
  expect(prompt).toContain('이미 쓴 장면')
  expect(prompt).toContain('맥주 캔을 수건으로 감싸서 땄어요')
})

it('gives the Coupang writer the whole scene of both kinds, not just first and last lines', async () => {
  add('첫 줄\n와이프가 면을 마시듯이 먹었어요\n끝 줄', { kind: 'coupang', days: 5 })
  add('화장실에서 캔을 땄어요', { days: 12 })
  const client = { search: async () => [{ productId: 1, itemId: 1, vendorItemId: 1, title: '소곱창 구이', salesPrice: 15000, ratingCount: 900, ratingAverage: 4.8 }],
    issue: async () => 'https://link.coupang.com/a/x' } as unknown as CoupangClient
  await expect(pickCoupangProduct(client, { keyword: '곱창', angle: 'snack' })).rejects.toThrow('stop')
  const prompt = ai.mock.calls[0][0] as string
  expect(prompt).toContain('와이프가 면을 마시듯이 먹었어요')
  expect(prompt).toContain('화장실에서 캔을 땄어요')
  expect(prompt.indexOf('이미 쓴 장면')).toBeLessThan(prompt.indexOf('## 글 쓰는 법'))
})

it('gives the topic planner the Coupang scene, since its point is only a product name', async () => {
  add('밥만 차리면 딸이 깨요', { kind: 'coupang', point: '쿠팡 · 포차우동' })
  await expect(planTopicBriefs({ count: 1, media: 'none' })).rejects.toThrow('stop')
  expect(ai.mock.calls[0][0]).toContain('밥만 차리면 딸이 깨요')
})
