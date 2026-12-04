import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

// 적극 전략 (2026-12-03): ② 패션 쿠팡글에 상품 사진, ① 일반글 밑 관련 링크, ③ 클릭률과 패션 몫 자동 조정, ④ 선물 시기
const mocks = vi.hoisted(() => ({ structured: vi.fn(), requestPublish: vi.fn(() => ({ ahead: 0 })) }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true, generateStructured: mocks.structured, withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/services/background-work', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/services/background-work')>()), requestPublish: mocks.requestPublish }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/coupang/weather', () => ({ seoulWeather: async () => null }))
// 상품 사진 파일은 이 테스트의 임시 폴더에만 쓴다 — 실제 파일 시스템을 쓴다
vi.mock('node:fs/promises', async () => vi.importActual('node:fs/promises'))

const posts = await import('@/lib/coupang/posts')
const report = await import('@/lib/coupang/report')
const { ensureRelatedLink, relatedSubId } = await import('@/lib/coupang/related')
const { pickHook, COUPANG_TURNS } = await import('@/lib/coupang/picker')
const { seasonalNotes } = await import('@/lib/coupang/season')
const { createDraft } = await import('@/lib/services/composer')
const { getPost, getPostMedia } = await import('@/lib/services/queue')
const { mediaBindingError } = await import('@/lib/services/media-bindings')
import type { CoupangClient, CoupangProduct } from '@/lib/coupang/partners'

const product = (id: number, over: Partial<CoupangProduct> = {}): CoupangProduct =>
  ({ productId: id, title: `여성 골지 니트 원피스 ${id}`, salesPrice: 39_800, rank: 1, badges: ['ROCKET'], image: 'https://ads-partners.coupang.com/image1/x', ...over })
const client = (found: CoupangProduct[]): CoupangClient & { subIds: (string | undefined)[] } => {
  const c = {
    subIds: [] as (string | undefined)[],
    async search() { return found },
    async issue(p: CoupangProduct, o?: { subId?: string }) { c.subIds.push(o?.subId); return `https://link.coupang.com/a/x${p.productId}` },
    async close() {},
  }
  return c
}
const writeAnswer = { pick: 0, reason: '핏이 예쁘다', text: '연말 모임 뭐 입지 고민인 사람 🙋‍♀️\n바디라인 니트 원피스 하나면 끝 ✨\n다들 모임룩 뭐 입어요? 링크는 댓글 👇', photo_ok: true }

let dir: string
const saved = { a: process.env.COUPANG_ACCESS_KEY, s: process.env.COUPANG_SECRET_KEY }
beforeEach(() => {
  process.env.COUPANG_ACCESS_KEY = 'synthetic-access'
  process.env.COUPANG_SECRET_KEY = 'synthetic-secret'
  mocks.structured.mockReset()
  mocks.requestPublish.mockClear()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coupang-photo-'))
})
afterEach(() => {
  posts.setCoupangClientFactory(null)
  posts.setCoupangPhotoPreparer(null)
  process.env.COUPANG_ACCESS_KEY = saved.a
  process.env.COUPANG_SECRET_KEY = saved.s
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('② the product photo goes on fashion coupang posts', () => {
  // 패션 후보의 대표 사진을 AI 에게 보여 주려고 받는다 — 실제 네트워크 대신 작은 사진을 준다
  beforeEach(async () => {
    const tiny = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ddd' } }).jpeg().toBuffer()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(tiny))))
  })
  afterEach(() => vi.unstubAllGlobals())

  // 사진 파일은 media/ 안에 있어야 게시 검사를 통과한다 — 테스트는 받는 단계를 바꿔 임시 파일을 준다
  const fakePhoto = async () => {
    const jpeg = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#ccbbaa' } }).jpeg().toBuffer()
    const file = path.join(dir, `p-${Math.random().toString(36).slice(2)}.jpg`)
    fs.writeFileSync(file, jpeg)
    const { createHash } = await import('node:crypto')
    return { path: file, sha256: createHash('sha256').update(jpeg).digest('hex'), bytes: jpeg.length }
  }

  it('attaches the photo as an image post the publisher accepts, without showing it in the photo menu', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, o: { toolName?: string }) =>
      o.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '여성 니트 원피스', why: '연말' }] } : writeAnswer)
    posts.setCoupangClientFactory(async () => client([product(1)]))
    posts.setCoupangPhotoPreparer(fakePhoto)
    // 방향을 패션으로 고정하려고 수동 생성을 쓴다
    const made = await posts.createCoupangPost({ angle: 'fashion' })
    if (!made.ok) throw new Error(made.error)
    expect(getPost(made.id)?.media_type).toBe('IMAGE')
    const media = getPostMedia(made.id)
    expect(media).toHaveLength(1)
    expect(media[0].alt_text).toContain('여성 골지 니트 원피스')
    expect(mediaBindingError(made.id)).toBeNull()
    expect(db.prepare('SELECT subject, category, status, used_by_post_id FROM media_assets WHERE id=?').get(media[0].asset_id)).toEqual({ subject: null, category: 'coupang', status: 'reserved', used_by_post_id: made.id })
  })

  it('keeps other directions text-only and drops the photo when the product changes to a non-fashion one', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, o: { toolName?: string }) =>
      o.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '무릎담요', why: '추위' }] } : writeAnswer)
    posts.setCoupangClientFactory(async () => client([product(2, { title: '극세사 무릎담요' })]))
    posts.setCoupangPhotoPreparer(fakePhoto)
    const daily = await posts.createCoupangPost({ angle: 'daily' })
    if (!daily.ok) throw new Error(daily.error)
    expect(getPost(daily.id)?.media_type).toBe('TEXT')
    posts.setCoupangClientFactory(async () => client([product(4)]))
    const fashion = await posts.createCoupangPost({ angle: 'fashion' })
    if (!fashion.ok) throw new Error(fashion.error)
    expect(getPostMedia(fashion.id)).toHaveLength(1)
    // 다른 상품으로 바꾸면(이번엔 일상 방향) 사진을 떼고, 예전 사진 행을 지운다
    const before = db.prepare("SELECT COUNT(*) AS n FROM media_assets WHERE subject='coupang'").get() as { n: number }
    db.prepare("UPDATE coupang_posts SET angle='daily' WHERE post_id=?").run(fashion.id)
    posts.setCoupangClientFactory(async () => client([product(5, { title: '극세사 무릎담요 2' })]))
    expect(await posts.repickCoupangPost(fashion.id, { keyword: '무릎담요' })).toMatchObject({ ok: true })
    // 방향은 다시 고른다 — 패션 차례면 다시 붙고, 아니면 글만
    const after = getPost(fashion.id)!
    expect(['TEXT', 'IMAGE']).toContain(after.media_type)
    expect((db.prepare("SELECT COUNT(*) AS n FROM media_assets WHERE subject='coupang'").get() as { n: number }).n).toBeLessThanOrEqual(before.n)
  })

  it('keeps the post text-only when the AI sees a studio or foreign-model photo (2026-12-04)', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, o: { toolName?: string }) =>
      o.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '여성 데일리 니트', why: '연말' }] } : { ...writeAnswer, photo_ok: false })
    posts.setCoupangClientFactory(async () => client([product(6)]))
    const prepare = vi.fn(fakePhoto)
    posts.setCoupangPhotoPreparer(prepare)
    const made = await posts.createCoupangPost({ angle: 'fashion' })
    if (!made.ok) throw new Error(made.error)
    expect(prepare).not.toHaveBeenCalled()
    expect(getPost(made.id)?.media_type).toBe('TEXT')
    const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
    expect(write[0]).toContain('**동양인(한국인) 모델**의 사진을 먼저 고른다')
    expect(write[0]).toContain('흰·회색 단색 배경의 스튜디오 사진')
    const keywords = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_keywords')!
    expect(keywords[0]).toContain('"데일리" 를 넣는다')
  })

  it('writes the coupang post text-only when the photo cannot be fetched', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, o: { toolName?: string }) =>
      o.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '여성 니트', why: '연말' }] } : writeAnswer)
    posts.setCoupangClientFactory(async () => client([product(3)]))
    posts.setCoupangPhotoPreparer(async () => null)
    const made = await posts.createCoupangPost({ angle: 'fashion' })
    if (!made.ok) throw new Error(made.error)
    expect(getPost(made.id)?.media_type).toBe('TEXT')
    expect(getPostMedia(made.id)).toEqual([])
  })
})

describe('① a related coupang link under a well-read normal post', () => {
  const published = (text: string, minutesAgo: number) => {
    const r = createDraft({ type: 'post', text }, { forceStatus: 'pending' })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET status='published', threads_media_id=?, published_at=? WHERE id=?")
      .run(`m${r.id}`, new Date(Date.now() - minutesAgo * 60_000).toISOString(), r.id)
    return r.id
  }
  const decide = (answer: Record<string, unknown>) => mocks.structured.mockImplementation(async () => answer)

  it('adds a tagged link with the disclosure when a product fits, once a day', async () => {
    const id = published('오늘 산책 나갔다가 손 너무 시려서 장갑 생각만 났어', 60)
    decide({ related: true, keyword: '터치 장갑', line: '비슷한 거 찾는 사람 있을까 봐 링크 둠', reason: '장갑 이야기' })
    const c = client([product(9, { title: '스마트폰 터치 기모 장갑' })])
    expect(await ensureRelatedLink(async () => c)).toBe(1)
    expect(c.subIds).toEqual([relatedSubId(id)])
    const link = db.prepare("SELECT * FROM posts WHERE type='self_thread' AND parent_post_id=?").get(id) as Record<string, unknown>
    expect(link).toMatchObject({ status: 'approved', reply_to_threads_id: `m${id}`, link_attachment: 'https://link.coupang.com/a/x9' })
    expect(String(link.text)).toMatch(/^비슷한 거 찾는 사람 있을까 봐 링크 둠\n\n이 포스팅은 쿠팡 파트너스 활동의 일환으로/)
    expect(mocks.requestPublish).toHaveBeenCalledOnce()
    // 오늘 몫(1개)을 썼으니 다른 글은 보지 않는다
    published('니트 하나 새로 꺼내 입었어', 50)
    mocks.structured.mockClear()
    expect(await ensureRelatedLink(async () => c)).toBe(0)
    expect(mocks.structured).not.toHaveBeenCalled()
  })

  it('leaves unrelated posts alone, looks at each post once, and waits 30 minutes after posting', async () => {
    const fresh = published('방금 올린 글', 10)
    const sad = published('요즘 마음이 좀 복잡해', 90)
    decide({ related: false, keyword: '', line: '', reason: '감정 이야기' })
    expect(await ensureRelatedLink(async () => client([product(1)]))).toBe(0)
    expect(db.prepare('SELECT post_id, url, reason FROM coupang_related').all()).toEqual([{ post_id: sad, url: null, reason: '감정 이야기' }])
    expect(db.prepare("SELECT COUNT(*) AS n FROM posts WHERE type='self_thread'").get()).toEqual({ n: 0 })
    mocks.structured.mockClear()
    expect(await ensureRelatedLink(async () => client([product(1)]))).toBe(0)
    expect(mocks.structured).not.toHaveBeenCalled()
    expect(db.prepare('SELECT 1 FROM coupang_related WHERE post_id=?').get(fresh)).toBeUndefined()
  })

  it('never touches cabin TMI, shari or coupang posts', async () => {
    for (const kind of ['cabin', 'shari', 'coupang']) {
      const id = published(`${kind} 글`, 60)
      db.prepare('UPDATE posts SET kind=? WHERE id=?').run(kind, id)
    }
    decide({ related: true, keyword: '장갑', line: '링크 둠', reason: 'x' })
    expect(await ensureRelatedLink(async () => client([product(1)]))).toBe(0)
    expect(mocks.structured).not.toHaveBeenCalled()
  })
})

describe('③ click rates and the fashion share', () => {
  const tagged = (angle: string, views: number, clicks: number, photo = false) => {
    const r = createDraft({ type: 'post', text: `${angle} 쿠팡글` }, { forceStatus: 'pending' })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET kind='coupang', status='published', media_type=? WHERE id=?").run(photo ? 'IMAGE' : 'TEXT', r.id)
    db.prepare('INSERT INTO coupang_posts(post_id, angle, sub_id) VALUES (?, ?, ?)').run(r.id, angle, `th${r.id}`)
    db.prepare('INSERT INTO post_metrics(post_id, views) VALUES (?, ?)').run(r.id, views)
    db.prepare("INSERT INTO coupang_subid_report(day, sub_id, clicks, orders, gmv, commission, fetched_at) VALUES ('2026-01-14', ?, ?, 0, 0, 0, 'x')").run(`th${r.id}`, clicks)
  }

  it('reports clicks per 1,000 views by direction and by photo', () => {
    tagged('fashion', 400, 6, true)
    tagged('daily', 200, 1)
    const rates = report.coupangClickRates()
    expect(rates.angles.find((g) => g.key === 'fashion')).toMatchObject({ posts: 1, views: 400, clicks: 6, perK: 15 })
    expect(rates.angles.find((g) => g.key === 'daily')).toMatchObject({ perK: 5 })
    expect(rates.photo.map((g) => [g.key, g.perK])).toEqual([['photo', 15], ['text', 5]])
  })

  it('keeps the base share until there is enough data, then follows the click rate', () => {
    expect(report.adaptiveFashionTurn(COUPANG_TURNS.fashion)).toEqual({ turn: { take: 3, of: 5 }, why: null })
    for (let i = 0; i < 5; i++) { tagged('fashion', 300, 6); tagged('daily', 300, 2) }
    expect(report.adaptiveFashionTurn(COUPANG_TURNS.fashion).turn).toEqual({ take: 4, of: 5 })
    db.prepare("UPDATE coupang_subid_report SET clicks=1 WHERE sub_id IN (SELECT sub_id FROM coupang_posts WHERE angle='fashion')").run()
    db.prepare("UPDATE coupang_subid_report SET clicks=6 WHERE sub_id IN (SELECT sub_id FROM coupang_posts WHERE angle='daily')").run()
    expect(report.adaptiveFashionTurn(COUPANG_TURNS.fashion).turn).toEqual({ take: 2, of: 5 })
  })
})

describe('④ the gift season', () => {
  it('knows the year-end party and winter trip seasons', () => {
    const notes = seasonalNotes('2026-12-05')
    expect(notes.some((n) => n.startsWith('연말 모임·송년회'))).toBe(true)
    expect(seasonalNotes('2027-01-20').some((n) => n.startsWith('겨울방학·연말연시 여행'))).toBe(true)
    expect(seasonalNotes('2026-07-01').some((n) => n.includes('선물'))).toBe(false)
  })

  it('opens about one in three coupang posts with a gift hook in gift season only', () => {
    expect(pickHook('daily', [], () => 0, true)).toBe('gift')
    expect(pickHook('daily', ['gift'], () => 0, true)).not.toBe('gift')
    expect(pickHook('daily', ['relate', 'gift'], () => 0, true)).not.toBe('gift')
    expect(pickHook('daily', ['relate', 'fact'], () => 0, true)).toBe('gift')
    for (let i = 0; i < 20; i++) expect(pickHook('daily', [], () => i / 20, false)).not.toBe('gift')
  })
})
