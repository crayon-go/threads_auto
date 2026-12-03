import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apiCommissionReport, apiDeeplink, apiSearch, authorization, coupangApiConfigured, setCoupangFetch, signedDate } from '../src/lib/coupang/open-api'
import { fromApi, openCoupangClient } from '../src/lib/coupang/partners'
import { eligible, popularity } from '../src/lib/coupang/picker'

type Sent = { url: string; method: string; auth: string; body: unknown }
let sent: Sent[] = []
const reply = (data: unknown, extra: Record<string, unknown> = { rCode: '0', rMessage: '' }, status = 200) => {
  setCoupangFetch((async (url: string, init: RequestInit) => {
    sent.push({ url, method: String(init.method), auth: String((init.headers as Record<string, string>).Authorization), body: init.body ? JSON.parse(String(init.body)) : undefined })
    return new Response(JSON.stringify({ ...extra, data }), { status })
  }) as unknown as typeof fetch)
}

const saved = { a: process.env.COUPANG_ACCESS_KEY, s: process.env.COUPANG_SECRET_KEY }
beforeEach(() => {
  sent = []
  process.env.COUPANG_ACCESS_KEY = 'synthetic-access'
  process.env.COUPANG_SECRET_KEY = 'synthetic-secret'
})
afterEach(() => {
  setCoupangFetch(null)
  process.env.COUPANG_ACCESS_KEY = saved.a
  process.env.COUPANG_SECRET_KEY = saved.s
})

describe('coupang Open API (2026-12-03)', () => {
  it('signs each request the way the partners guide says', () => {
    const now = new Date('2026-12-03T05:06:07Z')
    expect(signedDate(now)).toBe('261203T050607Z')
    const path = '/v2/providers/affiliate_open_api/apis/openapi/v1/products/search'
    const expected = createHmac('sha256', 'k2').update('261203T050607Z' + 'GET' + path + 'keyword=a&limit=10').digest('hex')
    expect(authorization('GET', path, 'keyword=a&limit=10', { access: 'k1', secret: 'k2' }, now))
      .toBe(`CEA algorithm=HmacSHA256, access-key=k1, signed-date=261203T050607Z, signature=${expected}`)
  })

  it('needs both keys', async () => {
    expect(coupangApiConfigured()).toBe(true)
    delete process.env.COUPANG_SECRET_KEY
    expect(coupangApiConfigured()).toBe(false)
    await expect(apiSearch('우산')).rejects.toThrow('API 키가 없습니다')
  })

  it('searches at most 10 and maps products for the picker', async () => {
    reply({ productData: [{ productId: 7, productName: '여성 슬림 니트 원피스', productPrice: 39800, productImage: 'https://ads-partners.coupang.com/image1/x', categoryName: '여성패션', rank: 1, isRocket: true }] })
    const found = await (await openCoupangClient()).search('여성 니트 원피스')
    expect(sent[0].url).toContain('/products/search?keyword=%EC%97%AC%EC%84%B1')
    expect(sent[0].url).toContain('limit=10')
    expect(found).toEqual([{ productId: 7, title: '여성 슬림 니트 원피스', image: 'https://ads-partners.coupang.com/image1/x', salesPrice: 39800,
      categoryName: '여성패션', rank: 1, badges: ['ROCKET'] }])
  })

  it('reads goldbox and the women fashion and living bests', async () => {
    reply([{ productId: 1, productName: 'a' }, { productId: 2, productName: 'b' }])
    const client = await openCoupangClient()
    expect((await client.discover!('goldbox')).map((p) => p.rank)).toEqual([1, 2])
    await client.discover!('fashion')
    await client.discover!('living')
    await client.discover!('beauty')
    await client.discover!('sports')
    await client.discover!('home')
    expect(sent.map((s) => s.url.split('/v1')[1])).toEqual(['/products/goldbox', '/products/bestcategories/1001?limit=20', '/products/bestcategories/1014?limit=20',
      '/products/bestcategories/1010?limit=20', '/products/bestcategories/1017?limit=20', '/products/bestcategories/1015?limit=20'])
  })

  it('makes a short link from the plain product address with the post tag', async () => {
    reply([{ originalUrl: 'x', shortenUrl: 'https://link.coupang.com/a/abc123', landingUrl: 'y' }])
    const url = await (await openCoupangClient()).issue({ productId: 9684903881, title: 't' }, { subId: 'th42' })
    expect(url).toBe('https://link.coupang.com/a/abc123')
    expect(sent[0]).toMatchObject({ method: 'POST', body: { coupangUrls: ['https://www.coupang.com/vp/products/9684903881'], subId: 'th42' } })
    reply([{ shortenUrl: 'https://link.coupang.com/a/gold9' }])
    expect(await (await openCoupangClient()).issuePage!('https://www.coupang.com/np/goldbox', { subId: 'th42' })).toBe('https://link.coupang.com/a/gold9')
    expect(sent.at(-1)!.body).toEqual({ coupangUrls: ['https://www.coupang.com/np/goldbox'], subId: 'th42' })
    reply([{ shortenUrl: '' }])
    await expect(apiDeeplink(1)).rejects.toThrow('비었습니다')
  })

  it('treats a non-zero rCode as a failure even with HTTP 200', async () => {
    reply(null, { rCode: '400', rMessage: 'url convert failed' })
    await expect(apiDeeplink(1)).rejects.toThrow('url convert failed')
    reply(null, { rCode: '0' }, 429)
    await expect(apiSearch('우산')).rejects.toThrow('429')
  })

  it('asks for reports with yyyyMMdd dates', async () => {
    reply([{ date: '20261201', subId: 'th1', click: 3 }])
    expect(await apiCommissionReport('2026-11-02', '2026-12-01')).toHaveLength(1)
    expect(sent[0].url).toContain('/reports/commission?startDate=20261102&endDate=20261201')
  })
})

describe('picking from API products without reviews', () => {
  it('lets products without review data through and ranks search results by the coupang rank', () => {
    const first = fromApi({ productId: 1, productName: '여성 골지 니트', productPrice: 29000, rank: 1, isRocket: true }, 0)
    const tenth = fromApi({ productId: 2, productName: '여성 골지 니트 2', productPrice: 29000, rank: 10 }, 9)
    expect(eligible(first, new Set())).toBe(true)
    expect(eligible({ ...first, salesPrice: 3000 }, new Set())).toBe(false)
    expect(eligible({ ...first, title: '여성 레이스 란제리' }, new Set(), false, true)).toBe(false)
    expect(popularity(first)).toBeGreaterThan(popularity(tenth))
    // 베스트 목록 순위는 예전처럼
    expect(popularity(tenth, { rank: 1 })).toBeGreaterThan(popularity(tenth, { rank: 20 }))
  })
})
