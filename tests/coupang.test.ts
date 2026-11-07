import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ structured: vi.fn(), requestPublish: vi.fn(() => ({ ahead: 0 })) }))
vi.mock('@/lib/clients/claude', () => ({
  isClaudeConfigured: () => true,
  generateStructured: mocks.structured,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/services/background-work', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/background-work')>()),
  requestPublish: mocks.requestPublish,
}))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const { assignCoupangSlots } = await import('@/lib/scheduler/planner')
const { eligible, pickCoupangProduct, popularity } = await import('@/lib/coupang/picker')
const posts = await import('@/lib/coupang/posts')
const { setCoupangCredentials, getCoupangCredentials, getCoupangCredentialStatus } = await import('@/lib/coupang/credentials')
const { createDraft } = await import('@/lib/services/composer')
const { getPost } = await import('@/lib/services/queue')
const { seoulToUtc, toIso } = await import('@/lib/time')
import type { CoupangClient, CoupangProduct } from '@/lib/coupang/partners'

let stateDir: string
beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coupang-test-'))
  process.env.COUPANG_STATE_DIR = stateDir
  mocks.structured.mockReset()
  mocks.requestPublish.mockClear()
})
afterEach(() => {
  posts.setCoupangClientFactory(null)
  delete process.env.COUPANG_STATE_DIR
  fs.rmSync(stateDir, { recursive: true, force: true })
})

const product = (id: number, over: Partial<CoupangProduct> = {}): CoupangProduct => ({
  productId: id, itemId: id * 10, vendorItemId: id * 100, title: `상품 ${id} 자동 장우산, 1개, 블랙`,
  salesPrice: 19_900, ratingAverage: 4.8, ratingCount: 2_000, valid: true, badges: ['ROCKET_MERCHANT'], ...over,
})

function fakeClient(found: CoupangProduct[]): CoupangClient & { searched: string[]; issued: number[] } {
  const client = {
    searched: [] as string[],
    issued: [] as number[],
    async search(keyword: string) { client.searched.push(keyword); return found },
    async issue(p: CoupangProduct) { client.issued.push(p.productId); return `https://link.coupang.com/a/x${p.productId}` },
    async close() {},
  }
  return client
}

/** AI 응답: 검색어 계획 → 고르기·글쓰기 */
function aiAnswers(pick = 0) {
  mocks.structured.mockImplementation(async (_prompt: string, _schema: unknown, _zod: unknown, opts: { toolName?: string }) =>
    opts.toolName === 'coupang_keywords'
      ? { keywords: [{ keyword: '자동 장우산', why: '장마' }, { keyword: '휴대용 가습기', why: '건조' }, { keyword: '압축팩', why: '여행' }] }
      : { pick, reason: '리뷰가 많고 지금 필요한 물건', text: '비 오는 날 우산 펴기 귀찮을 때 이거 편하겠더라\n버튼 하나로 펴지는 자동 장우산\n링크는 댓글에 둘게요 👇' })
}

describe('daily plan', () => {
  const day = '2026-01-15'
  const at = (h: number) => toIso(seoulToUtc(day, h, 0))
  const slot = (h: number) => {
    const r = createDraft({ type: 'post', text: '', media_type: 'TEXT', scheduled_at: at(h) }, { forceStatus: 'draft', allowEmpty: true })
    if (!r.ok) throw new Error(r.error)
    return r.id
  }
  const kinds = () => (db.prepare("SELECT kind FROM posts WHERE type='post' ORDER BY scheduled_at").all() as { kind: string | null }[]).map((r) => r.kind)
  const bounds = [seoulToUtc(day, 0, 0).getTime(), seoulToUtc(day, 24, 0).getTime()] as const

  it('alternates normal and coupang posts, starting and ending with a normal one', () => {
    const ids = [9, 11, 13, 15, 17].map(slot)
    expect(assignCoupangSlots(...bounds, ids, 2)).toBe(2)
    expect(kinds()).toEqual([null, 'coupang', null, 'coupang', null])
  })

  it('never puts two coupang posts next to each other, even when asked for more', () => {
    const ids = [9, 11, 13, 15].map(slot)
    expect(assignCoupangSlots(...bounds, ids, 5)).toBe(2)
    expect(kinds()).toEqual([null, 'coupang', null, 'coupang'])
  })

  it('counts posts already placed today and leaves them alone', () => {
    const done = createDraft({ type: 'post', text: '직접 올린 글', scheduled_at: at(8) }, { forceStatus: 'approved' })
    if (!done.ok) throw new Error(done.error)
    const ids = [10, 12].map(slot)
    expect(assignCoupangSlots(...bounds, ids, 1)).toBe(1)
    expect(kinds()).toEqual([null, 'coupang', null])
  })

  it('does nothing when switched off', () => {
    expect(assignCoupangSlots(...bounds, [9, 11, 13].map(slot), 0)).toBe(0)
    expect(kinds()).toEqual([null, null, null])
  })
})

describe('picking a product', () => {
  it('drops sold-out, adult, little-reviewed, low-rated, out-of-range and health products', () => {
    const none = new Set<number>()
    expect(eligible(product(1), none)).toBe(true)
    expect(eligible(product(2, { isSoldOut: true }), none)).toBe(false)
    expect(eligible(product(3, { isAdult: true }), none)).toBe(false)
    expect(eligible(product(4, { ratingCount: 20 }), none)).toBe(false)
    expect(eligible(product(5, { ratingAverage: 3.9 }), none)).toBe(false)
    expect(eligible(product(6, { salesPrice: 990_000 }), none)).toBe(false)
    expect(eligible(product(7, { title: '종합 비타민 영양제 90정' }), none)).toBe(false)
    expect(eligible(product(8), new Set([8]))).toBe(false)
  })

  it('ranks by how much it sold', () => {
    expect(popularity(product(1, { ratingCount: 30_000 }))).toBeGreaterThan(popularity(product(2, { ratingCount: 300 })))
  })

  it('shows the AI the best sellers first and links the one it chose', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1, { ratingCount: 150 }), product(2, { ratingCount: 40_000 }), product(3, { isSoldOut: true })])
    const pick = await pickCoupangProduct(client, { angle: 'daily' })
    expect(pick.product.productId).toBe(2)
    expect(pick.url).toBe('https://link.coupang.com/a/x2')
    expect(client.issued).toEqual([2])
    const writePrompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    expect(writePrompt).not.toContain('상품 3')
    expect(writePrompt).toContain('써봤는데')
    // 인물의 '제품명 먼저 언급 금지' 는 이 글에만 풀어 준다
    expect(mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![3].system).toContain('적용하지 않는다')
  })

  it('searches only the given keyword when a person types one', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1)])
    await pickCoupangProduct(client, { keyword: '목베개', angle: 'crew' })
    expect(client.searched).toEqual(['목베개'])
    expect(mocks.structured.mock.calls.map((c) => c[3].toolName)).toEqual(['coupang_post'])
  })

  it('fails clearly when nothing passes the filters', async () => {
    aiAnswers(0)
    await expect(pickCoupangProduct(fakeClient([product(1, { ratingCount: 3 })]), { keyword: '우산' })).rejects.toThrow('조건에 맞는 상품')
  })
})

describe('coupang posts', () => {
  const slotAt = (minutes: number) => {
    const r = createDraft({ type: 'post', text: '', media_type: 'TEXT', scheduled_at: new Date(Date.now() + minutes * 60_000).toISOString() }, { forceStatus: 'draft', allowEmpty: true })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(r.id)
    return getPost(r.id)!
  }

  it('keeps the password encrypted on disk and only shows the id', () => {
    setCoupangCredentials({ id: 'me@example.com', password: 'secret-pass' })
    expect(fs.readFileSync(path.join(stateDir, 'credential.enc'), 'utf8')).not.toContain('secret-pass')
    expect(getCoupangCredentialStatus()).toEqual({ saved: true, id: 'me@example.com' })
    expect(getCoupangCredentials()).toEqual({ id: 'me@example.com', password: 'secret-pass' })
  })

  it('fills a coupang slot and sends it to the approval queue', async () => {
    setCoupangCredentials({ id: 'me@example.com', password: 'pw' })
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(1)]))
    const slot = slotAt(20)
    expect(await posts.fillCoupangSlot(slot)).toEqual({ ok: true })
    expect(getPost(slot.id)).toMatchObject({ status: 'pending', kind: 'coupang', generation_token: null, scheduled_at: slot.scheduled_at })
    expect(getPost(slot.id)!.text).toContain('자동 장우산')
    expect(db.prepare('SELECT product_id, url FROM coupang_posts WHERE post_id=?').get(slot.id)).toEqual({ product_id: 1, url: 'https://link.coupang.com/a/x1' })
  })

  it('turns the slot into a normal post when coupang cannot be reached', async () => {
    const noLogin = slotAt(20)
    expect(await posts.fillCoupangSlot(noLogin)).toMatchObject({ ok: false })
    expect(getPost(noLogin.id)).toMatchObject({ kind: null, text: '', status: 'draft' })

    setCoupangCredentials({ id: 'me@example.com', password: 'pw' })
    posts.setCoupangClientFactory(async () => { throw new Error('쿠팡 봇 차단') })
    const blocked = slotAt(30)
    expect(await posts.fillCoupangSlot(blocked)).toEqual({ ok: false, error: '쿠팡 봇 차단' })
    expect(getPost(blocked.id)).toMatchObject({ kind: null, text: '', status: 'draft', generation_token: null })
  })

  it('posts the disclosure and link as a self-thread once the post is up, only once', async () => {
    setCoupangCredentials({ id: 'me@example.com', password: 'pw' })
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(1)]))
    const made = await posts.createCoupangPost()
    if (!made.ok) throw new Error(made.error)
    expect(getPost(made.id)).toMatchObject({ status: 'pending', kind: 'coupang', scheduled_at: null })
    expect(await posts.ensureCoupangLinks()).toBe(0)

    db.prepare("UPDATE posts SET status='published', threads_media_id='root-1', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(made.id)
    expect(await posts.ensureCoupangLinks()).toBe(1)
    expect(await posts.ensureCoupangLinks()).toBe(0)
    const link = db.prepare("SELECT * FROM posts WHERE type='self_thread'").get() as Record<string, unknown>
    expect(link).toMatchObject({
      status: 'approved', parent_post_id: made.id, reply_to_threads_id: 'root-1',
      link_attachment: 'https://link.coupang.com/a/x1',
      text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.\n\nhttps://link.coupang.com/a/x1',
    })
    expect(mocks.requestPublish).toHaveBeenCalledWith(link.id, link.content_revision)
    expect(posts.listCoupangPosts()[0]).toMatchObject({ id: made.id, link: { id: link.id, status: 'approved' } })
  })

  it('does not let the normal regenerate rewrite a coupang post', async () => {
    const { regeneratePost } = await import('../src/lib/services/content-generator')
    const r = createDraft({ type: 'post', text: '쿠팡글 본문', generated_by: 'ai' }, { forceStatus: 'pending' })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(r.id)
    expect(await regeneratePost(r.id)).toMatchObject({ ok: false, error: expect.stringContaining('다른 상품으로') })
  })
})
