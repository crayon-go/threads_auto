import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

// 적극 전략 (2026-12-03): ② 쿠팡글에 사진, ① 일반글 밑 관련 링크, ③ 클릭률, ④ 선물 시기.
// 2026-12-13 대개편: ② 는 패션 글의 모델 사진에서 모든 쿠팡글의 후킹 이미지로, ③ 의 패션 몫 자동 조정은 없앴다
const mocks = vi.hoisted(() => ({ structured: vi.fn(), requestPublish: vi.fn(() => ({ ahead: 0 })) }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true, generateStructured: mocks.structured, withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/services/background-work', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/services/background-work')>()), requestPublish: mocks.requestPublish }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/coupang/weather', () => ({ seoulWeather: async () => null }))
// 상품 사진 파일은 이 테스트의 임시 폴더에만 쓴다 — 실제 파일 시스템을 쓴다
vi.mock('node:fs/promises', async () => vi.importActual('node:fs/promises'))
// 후킹 이미지는 setHookImageMaker 로 가짜를 꽂는다 — 진짜 이미지 편집 준비는 부르지 않는다
vi.mock('@/lib/media/image-prep', () => ({ prepareForImageEdit: async () => { throw new Error('이미지 편집은 이 테스트에서 부르지 않는다') } }))

const posts = await import('@/lib/coupang/posts')
const report = await import('@/lib/coupang/report')
const { ensureRelatedLink, relatedSubId } = await import('@/lib/coupang/related')
const { pickHook } = await import('@/lib/coupang/picker')
const { setHookImageMaker } = await import('@/lib/coupang/hook-image')
const { seasonalNotes } = await import('@/lib/coupang/season')
const { createDraft } = await import('@/lib/services/composer')
const { getPost, getPostMedia } = await import('@/lib/services/queue')
const { mediaBindingError } = await import('@/lib/services/media-bindings')
import type { CoupangClient, CoupangProduct } from '@/lib/coupang/partners'

const product = (id: number, over: Partial<CoupangProduct> = {}): CoupangProduct =>
  ({ productId: id, title: `하기스 네이처메이드 밴드형 기저귀 ${id}`, salesPrice: 39_800, rank: 1, badges: ['ROCKET'], image: 'https://ads-partners.coupang.com/image1/x', ...over })
const client = (found: CoupangProduct[]): CoupangClient & { subIds: (string | undefined)[] } => {
  const c = {
    subIds: [] as (string | undefined)[],
    async search() { return found },
    async issue(p: CoupangProduct, o?: { subId?: string }) { c.subIds.push(o?.subId); return `https://link.coupang.com/a/x${p.productId}` },
    async close() {},
  }
  return c
}
const writeAnswer = {
  pick: 0, reason: '후기가 가장 많다', text: '기저귀 앞뒤 거꾸로 채운 사람 여기 있어요 🥹\n밴드형이라 새벽에도 한 손으로 채우기 편하더라고요 🍼\n다들 기저귀 뭐 쓰세요? 링크는 댓글에 👇',
  image_concept: '새벽 수유등 아래 아기방 탁자 위에 기저귀 팩이 놓여 있고 아빠 손이 하나를 집는다.', image_caption: '새벽 3시 필수템',
}

let dir: string
const saved = { a: process.env.COUPANG_ACCESS_KEY, s: process.env.COUPANG_SECRET_KEY }
beforeEach(() => {
  process.env.COUPANG_ACCESS_KEY = 'synthetic-access'
  process.env.COUPANG_SECRET_KEY = 'synthetic-secret'
  mocks.structured.mockReset()
  mocks.requestPublish.mockClear()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coupang-photo-'))
  // 진짜 이미지 모델은 부르지 않는다 — 후킹 이미지를 보는 테스트만 가짜를 바꿔 꽂는다
  setHookImageMaker(async () => null)
})
afterEach(() => {
  posts.setCoupangClientFactory(null)
  posts.setCoupangPhotoPreparer(null)
  setHookImageMaker(null)
  process.env.COUPANG_ACCESS_KEY = saved.a
  process.env.COUPANG_SECRET_KEY = saved.s
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('② a hook image built from the product photo goes on every coupang post (2026-12-13)', () => {
  // 후보의 대표 사진을 AI 에게 보여 주려고 받는다 — 실제 네트워크 대신 작은 사진을 준다
  beforeEach(async () => {
    const tiny = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ddd' } }).jpeg().toBuffer()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(tiny))))
  })
  afterEach(() => vi.unstubAllGlobals())

  // 사진 파일은 media/ 안에 있어야 게시 검사를 통과한다 — 테스트는 받는 단계·만드는 단계를 바꿔 임시 파일을 준다
  const fakePhoto = async (name = 'p') => {
    const jpeg = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#ccbbaa' } }).jpeg().toBuffer()
    const file = path.join(dir, `${name}-${Math.random().toString(36).slice(2)}.jpg`)
    fs.writeFileSync(file, jpeg)
    const { createHash } = await import('node:crypto')
    return { path: file, sha256: createHash('sha256').update(jpeg).digest('hex'), bytes: jpeg.length }
  }
  const answers = () => mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, o: { toolName?: string }) =>
    o.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '신생아 기저귀', why: '육아' }] } : writeAnswer)
  const attached = (postId: number) => getPostMedia(postId).map((m) => m.local_path)

  it('attaches the hook image made from the product photo, in a way the publisher accepts, without showing it in the photo menu', async () => {
    answers()
    posts.setCoupangClientFactory(async () => client([product(1)]))
    let productPhoto = ''
    posts.setCoupangPhotoPreparer(async () => { const p = await fakePhoto('product'); productPhoto = p.path; return p })
    let hookPhoto = ''
    const maker = vi.fn(async () => { const p = await fakePhoto('hook'); hookPhoto = p.path; return p })
    setHookImageMaker(maker)
    const made = await posts.createCoupangPost({ angle: 'baby' })
    if (!made.ok) throw new Error(made.error)
    // 글을 쓴 AI 가 구상한 장면·문구로, 상품 사진을 바탕으로 만든다
    expect(maker).toHaveBeenCalledWith({ productPhoto: expect.objectContaining({ path: productPhoto }), title: '하기스 네이처메이드 밴드형 기저귀 1',
      angle: 'baby', concept: writeAnswer.image_concept, caption: writeAnswer.image_caption })
    expect(getPost(made.id)?.media_type).toBe('IMAGE')
    expect(attached(made.id)).toEqual([hookPhoto])
    // 바탕이 된 상품 사진 파일은 지운다
    expect(fs.existsSync(productPhoto)).toBe(false)
    const media = getPostMedia(made.id)
    expect(media[0].alt_text).toContain('하기스 네이처메이드 밴드형 기저귀')
    expect(mediaBindingError(made.id)).toBeNull()
    expect(db.prepare('SELECT subject, category, status, used_by_post_id FROM media_assets WHERE id=?').get(media[0].asset_id)).toEqual({ subject: null, category: 'coupang', status: 'reserved', used_by_post_id: made.id })
  })

  it('falls back to the plain product photo when the hook image cannot be made', async () => {
    answers()
    posts.setCoupangClientFactory(async () => client([product(2)]))
    let productPhoto = ''
    posts.setCoupangPhotoPreparer(async () => { const p = await fakePhoto('product'); productPhoto = p.path; return p })
    setHookImageMaker(async () => null)
    const made = await posts.createCoupangPost({ angle: 'food' })
    if (!made.ok) throw new Error(made.error)
    expect(getPost(made.id)?.media_type).toBe('IMAGE')
    expect(attached(made.id)).toEqual([productPhoto])
    expect(fs.existsSync(productPhoto)).toBe(true)
    expect(mediaBindingError(made.id)).toBeNull()
  })

  it('writes the coupang post text-only when the product photo cannot be fetched, without trying a hook image', async () => {
    answers()
    posts.setCoupangClientFactory(async () => client([product(3)]))
    posts.setCoupangPhotoPreparer(async () => null)
    const maker = vi.fn(async () => fakePhoto('hook'))
    setHookImageMaker(maker)
    const made = await posts.createCoupangPost({ angle: 'snack' })
    if (!made.ok) throw new Error(made.error)
    expect(maker).not.toHaveBeenCalled()
    expect(getPost(made.id)?.media_type).toBe('TEXT')
    expect(getPostMedia(made.id)).toEqual([])
  })

  it('drops the old photo when the product changes and the new one has no photo', async () => {
    answers()
    posts.setCoupangClientFactory(async () => client([product(4)]))
    posts.setCoupangPhotoPreparer(() => fakePhoto('product'))
    setHookImageMaker(() => fakePhoto('hook'))
    const made = await posts.createCoupangPost({ angle: 'baby' })
    if (!made.ok) throw new Error(made.error)
    const [old] = attached(made.id)
    expect(fs.existsSync(old)).toBe(true)
    posts.setCoupangClientFactory(async () => client([product(5)]))
    posts.setCoupangPhotoPreparer(async () => null)
    expect(await posts.repickCoupangPost(made.id, { keyword: '기저귀' })).toMatchObject({ ok: true })
    expect(getPost(made.id)?.media_type).toBe('TEXT')
    expect(getPostMedia(made.id)).toEqual([])
    expect(db.prepare("SELECT COUNT(*) AS n FROM media_assets WHERE category='coupang'").get()).toEqual({ n: 0 })
    await vi.waitFor(() => expect(fs.existsSync(old)).toBe(false))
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

  it('never touches coupang posts', async () => {
    for (const kind of ['coupang']) {
      const id = published(`${kind} 글`, 60)
      db.prepare('UPDATE posts SET kind=? WHERE id=?').run(kind, id)
    }
    decide({ related: true, keyword: '장갑', line: '링크 둠', reason: 'x' })
    expect(await ensureRelatedLink(async () => client([product(1)]))).toBe(0)
    expect(mocks.structured).not.toHaveBeenCalled()
  })
})

describe('③ click rates', () => {
  const tagged = (angle: string, views: number, clicks: number, photo = false) => {
    const r = createDraft({ type: 'post', text: `${angle} 쿠팡글` }, { forceStatus: 'pending' })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET kind='coupang', status='published', media_type=? WHERE id=?").run(photo ? 'IMAGE' : 'TEXT', r.id)
    db.prepare('INSERT INTO coupang_posts(post_id, angle, sub_id) VALUES (?, ?, ?)').run(r.id, angle, `th${r.id}`)
    db.prepare('INSERT INTO post_metrics(post_id, views) VALUES (?, ?)').run(r.id, views)
    db.prepare("INSERT INTO coupang_subid_report(day, sub_id, clicks, orders, gmv, commission, fetched_at) VALUES ('2026-01-14', ?, ?, 0, 0, 0, 'x')").run(`th${r.id}`, clicks)
  }

  it('reports clicks per 1,000 views by direction and by photo', () => {
    tagged('baby', 400, 6, true)
    tagged('snack', 200, 1)
    const rates = report.coupangClickRates()
    expect(rates.angles.find((g) => g.key === 'baby')).toMatchObject({ label: '육아·산모', posts: 1, views: 400, clicks: 6, perK: 15 })
    expect(rates.angles.find((g) => g.key === 'snack')).toMatchObject({ label: '술안주', perK: 5 })
    expect(rates.photo.map((g) => [g.key, g.perK])).toEqual([['photo', 15], ['text', 5]])
  })

  it('keeps naming the directions of posts written before the 2026-12-13 overhaul', () => {
    tagged('fashion', 300, 3)
    expect(report.coupangClickRates().angles.map((g) => [g.key, g.label])).toEqual([['fashion', '패션']])
  })
})

describe('④ the gift season', () => {
  it('knows the year-end party and winter trip seasons', () => {
    const notes = seasonalNotes('2026-12-05')
    expect(notes.some((n) => n.startsWith('연말 모임·송년회'))).toBe(true)
    expect(seasonalNotes('2027-01-20').some((n) => n.startsWith('겨울방학·연말연시'))).toBe(true)
    // 12/13 개편: 의류는 고르지 않으니 시기 힌트에도 옷차림을 넣지 않는다
    expect(seasonalNotes('2026-12-05').some((n) => /룩|니트|원피스|겨울옷/.test(n))).toBe(false)
    expect(seasonalNotes('2026-07-01').some((n) => n.includes('선물'))).toBe(false)
  })

  it('opens some coupang posts with a gift hook in gift season only — not if one of the last three had it', () => {
    // 2026-12-13: 하루 10개라 셋에 하나보다 드물게 — 최근 세 글을 본다 (예전엔 두 글)
    expect(pickHook([], () => 0, true)).toBe('gift')
    expect(pickHook(['gift'], () => 0, true)).not.toBe('gift')
    expect(pickHook(['relate', 'gift'], () => 0, true)).not.toBe('gift')
    expect(pickHook(['relate', 'fact', 'gift'], () => 0, true)).not.toBe('gift')
    expect(pickHook(['relate', 'fact', 'versus', 'gift'], () => 0, true)).toBe('gift')
    for (let i = 0; i < 20; i++) expect(pickHook([], () => i / 20, false)).not.toBe('gift')
  })
})
