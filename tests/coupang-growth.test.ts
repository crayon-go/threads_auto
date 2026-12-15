import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

// 적극 전략 (2026-12-03): ② 쿠팡글에 사진, ① 일반글 밑 관련 링크, ③ 클릭률, ④ 선물 시기(2026-12-14 에 뺐다).
// 2026-12-13 대개편: ② 는 패션 글의 모델 사진에서 모든 쿠팡글의 후킹 이미지로, ③ 의 패션 몫 자동 조정은 없앴다
const mocks = vi.hoisted(() => ({ structured: vi.fn(), requestPublish: vi.fn(() => ({ ahead: 0 })) }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true, generateStructured: mocks.structured, withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/services/background-work', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/services/background-work')>()), requestPublish: mocks.requestPublish }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
// 상품 사진 파일은 이 테스트의 임시 폴더에만 쓴다 — 실제 파일 시스템을 쓴다
vi.mock('node:fs/promises', async () => vi.importActual('node:fs/promises'))
// 후킹 이미지는 setHookImageMaker 로 가짜를 꽂는다 — 진짜 이미지 편집 준비는 부르지 않는다
vi.mock('@/lib/media/image-prep', () => ({ prepareForImageEdit: async () => { throw new Error('이미지 편집은 이 테스트에서 부르지 않는다') } }))

const posts = await import('@/lib/coupang/posts')
const report = await import('@/lib/coupang/report')
const { ensureRelatedLink, relatedSubId } = await import('@/lib/coupang/related')
const { pickHook } = await import('@/lib/coupang/picker')
const { hookImagePrompt, setHookImageMaker } = await import('@/lib/coupang/hook-image')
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
  picks: [0], names: ['하기스 네이처메이드'], downsides: [''], reason: '후기가 가장 많다', text: '기저귀 앞뒤 거꾸로 채운 사람 여기 있어요 🥹\n밴드형이라 새벽에도 한 손으로 채우기 편하더라고요 🍼\n다들 기저귀 뭐 쓰세요? 링크는 댓글에 👇',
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

  it('makes the tenth coupang post a list of three, building its hook image from the three product photos side by side (2026-12-14)', async () => {
    // 앞선 쿠팡글 9개가 모두 상품 하나
    for (let i = 0; i < 9; i++) {
      const id = Number(db.prepare("INSERT INTO posts(type,status,text,kind) VALUES ('post','published','지난 쿠팡글','coupang')").run().lastInsertRowid)
      db.prepare("INSERT INTO coupang_posts(post_id, title, product_id, created_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z')").run(id, `지난 상품 ${i}`, 900 + i)
    }
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, o: { toolName?: string }) =>
      o.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '신생아 기저귀', why: '육아' }] }
        : { ...writeAnswer, picks: [0, 1, 2], names: ['기저귀 A', '기저귀 B', '기저귀 C'], downsides: ['', '', ''],
          text: '새벽 기저귀 갈이 버티게 해 주는 것들 3가지, 리뷰 뒤져서 골랐어요 🍼\n밤마다 헤매서요 🥹\n1. 기저귀 A\n2. 기저귀 B\n3. 기저귀 C\n다들 뭐 쓰세요? 링크는 댓글에 👇' })
    posts.setCoupangClientFactory(async () => client([product(1), product(2), product(3), product(4)]))
    const products: string[] = []
    posts.setCoupangPhotoPreparer(async () => { const p = await fakePhoto('product'); products.push(p.path); return p })
    const maker = vi.fn(async (input: { productPhoto: { path: string } }) => {
      // 세 사진을 나란히 붙인 사진에서 만든다
      expect(await sharp(input.productPhoto.path).metadata()).toMatchObject({ width: 1800, height: 600 })
      return fakePhoto('hook')
    })
    setHookImageMaker(maker)
    const made = await posts.createCoupangPost({ angle: 'baby' })
    if (!made.ok) throw new Error(made.error)
    expect(maker).toHaveBeenCalledWith(expect.objectContaining({ title: '기저귀 A / 기저귀 B / 기저귀 C', count: 3 }))
    expect(products.every((p) => !fs.existsSync(p))).toBe(true)
    const row = db.prepare('SELECT format, hook, items_json, link_note FROM coupang_posts WHERE post_id=?').get(made.id) as { format: string; hook: string; items_json: string; link_note: string }
    expect(row).toMatchObject({ format: 'list', hook: 'list' })
    expect(JSON.parse(row.items_json).map((i: { productId: number }) => i.productId)).toEqual([1, 2, 3])
    expect(row.link_note.split('\n').filter((l) => l.startsWith('https://'))).toHaveLength(3)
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

describe('④ no gift season', () => {
  it('never picks a gift hook — weather and season are not looked at any more (2026-12-14)', () => {
    for (let i = 0; i < 20; i++) expect(pickHook([], () => i / 20)).not.toBe('gift')
  })
})

describe('hook image prompt', () => {
  const input = { title: '신생아 기저귀', concept: '새벽 아기방, 작은 아기 발 옆의 기저귀', caption: '새벽 3시 필수템' }
  it('keeps every person, baby hand or foot out of a baby image — the safety filter blocked one (2026-12-14 #1513)', () => {
    const baby = hookImagePrompt({ ...input, angle: 'baby' })
    expect(baby).toContain('none at all')
    expect(baby).not.toMatch(/tiny hand|foot at most/)
    expect(hookImagePrompt({ ...input, angle: 'food' })).toContain('No babies or children')
  })

  it('drops the written scene and every person on the retry after a safety block', () => {
    const safe = hookImagePrompt({ ...input, angle: 'food' }, true)
    expect(safe).not.toContain(input.concept)
    expect(safe).toContain('none at all')
    expect(safe).toContain(input.caption)
  })
})
