/**
 * 쿠팡파트너스 상품 검색·링크 생성 — naver_blog 의 coupang-partners.ts 를 옮겨 왔다 (2026-11-07).
 *
 * 화면 앱이 하는 그대로 움직인다: 링크 생성 화면 검색창에 검색어 → 검색 → 상품의 링크 생성 화면.
 * API 를 직접 부르지 않는다 — 화면 요청에 앱이 만든 x-token 이 붙어 있어 흉내 내면 깨지기 쉽다.
 * naver_blog 실측 (2026-11-05):
 *   - 검색: POST /api/v1/search → data.products[] (productId, itemId, vendorItemId, title, image, salesPrice,
 *     discountRate, ratingAverage, ratingCount, badges, isSoldOut, isAdult, valid, filtered …), 응답 순서 = 화면 순서
 *   - 링크 생성 화면이 열리면 POST /api/v1/banner/iframe/url → data.shortUrl "https://link.coupang.com/a/…"
 */
import type { Page } from 'playwright'
import { acquireCoupangLock, LINK_PAGE, openCoupangPartners } from './session'

export type CoupangProduct = {
  productId: number
  itemId: number
  vendorItemId: number
  type?: string
  title: string
  image?: string
  discountRate?: number
  originPrice?: number
  salesPrice?: number
  ratingAverage?: number
  ratingCount?: number
  badges?: string[]
  categoryId?: number
  travel?: boolean
  isSoldOut?: boolean
  isAdult?: boolean
  valid?: boolean
  filtered?: boolean
}

/**
 * 쿠팡파트너스 링크 생성 화면의 베스트 목록 (실측 2026-11-10): GET /api/v1/discovery/{list}?limit=20 — 20개씩
 * 화면에 있는 목록은 이 셋뿐이다 — 골드박스(오늘의 특가), 패션 베스트, 로켓프레시 베스트.
 */
export const BEST_LISTS = {
  goldbox: '골드박스 특가',
  fashion: '패션 베스트',
  'rocket-fresh': '로켓프레시 베스트',
} as const
export type BestList = keyof typeof BEST_LISTS

/** 상품 고르기가 쓰는 쿠팡 창구. 테스트·mock 모드에서는 가짜를 꽂는다. */
export type CoupangClient = {
  search(keyword: string): Promise<CoupangProduct[]>
  /** 베스트 목록 — 많이 팔리는 순서 그대로 */
  discover?(list: BestList): Promise<CoupangProduct[]>
  /** 검색에서 받은 상품의 단축 링크 (https://link.coupang.com/a/…) */
  issue(product: CoupangProduct): Promise<string>
  close(): Promise<void>
}

export const COUPANG_SHORT_URL = /^https:\/\/link\.coupang\.com\/a\/\w+$/

/** 링크 생성 화면 주소 — 상품의 '링크 생성' 버튼이 여는 주소와 같은 모양. */
export function linkGenerationUrl(product: CoupangProduct): string {
  const params = new URLSearchParams()
  const fields: [string, unknown][] = [
    ['type', product.type ?? 'PRODUCT'],
    ['itemId', product.itemId],
    ['productId', product.productId],
    ['vendorItemId', product.vendorItemId],
    ['image', product.image],
    ['title', product.title],
    ['discountRate', product.discountRate],
    ['originPrice', product.originPrice],
    ['salesPrice', product.salesPrice],
    ['travel', product.travel ?? false],
  ]
  for (const [key, value] of fields) if (value !== undefined && value !== null) params.append(`product[${key}]`, String(value))
  return `https://partners.coupang.com/#affiliate/ws/linkgeneration/${product.type ?? 'PRODUCT'}/${product.productId}/${product.itemId}?${params.toString()}`
}

const SEARCH_INPUT = "input[placeholder*='찾고 싶은 상품']"

const pause = (min = 1_500, spread = 1_500) => new Promise((resolve) => setTimeout(resolve, min + Math.floor(Math.random() * spread)))

async function ensureSearchPage(page: Page): Promise<void> {
  if (!/#affiliate\/ws\/link$/.test(page.url()) || !(await page.locator(SEARCH_INPUT).first().isVisible().catch(() => false))) {
    await page.goto(LINK_PAGE, { waitUntil: 'load', timeout: 60_000 })
  }
  await page.locator(SEARCH_INPUT).first().waitFor({ state: 'visible', timeout: 20_000 })
}

const rCodeOk = (body: { rCode?: unknown }) => body.rCode === undefined || String(body.rCode) === '0'

/** 로그인된 쿠팡파트너스 화면을 열어 검색·링크 생성 창구를 만든다. 닫을 때까지 쿠팡 브라우저 차례를 쥔다. */
export async function openCoupangClient(): Promise<CoupangClient> {
  const release = await acquireCoupangLock()
  let session
  try {
    session = await openCoupangPartners()
  } catch (error) {
    release()
    throw error
  }
  const { page } = session
  return {
    async search(keyword) {
      await ensureSearchPage(page)
      await pause()
      const input = page.locator(SEARCH_INPUT).first()
      await input.fill('')
      await input.type(keyword, { delay: 60 })
      const response = page.waitForResponse((res) => {
        if (!/\/api\/v1\/search$/.test(new URL(res.url()).pathname) || res.request().method() !== 'POST') return false
        try {
          return (JSON.parse(res.request().postData() ?? '{}') as { filter?: string }).filter === keyword
        } catch {
          return false
        }
      }, { timeout: 30_000 })
      await input.press('Enter')
      const res = await response
      if (res.status() !== 200) throw new Error(`쿠팡 검색 ${res.status()}: ${keyword}`)
      const body = (await res.json()) as { rCode?: unknown; rMessage?: string; data?: { products?: CoupangProduct[] } }
      if (!rCodeOk(body)) throw new Error(`쿠팡 검색 오류 (${String(body.rCode)} ${body.rMessage ?? ''}): ${keyword}`)
      return Array.isArray(body.data?.products) ? body.data.products : []
    },
    async discover(list) {
      // 화면이 여는 그대로 받는다 — 서버는 목록마다 20개까지만 준다 (limit 을 늘려도 20개, 2026-11-10 실측)
      const pattern = new RegExp(`/api/v1/discovery/${list}$`)
      const response = page.waitForResponse((res) => pattern.test(new URL(res.url()).pathname) && res.request().method() === 'GET', { timeout: 30_000 })
      await pause()
      await page.goto(`https://partners.coupang.com/#affiliate/ws/best/${list}`, { waitUntil: 'load', timeout: 60_000 })
      const res = await response
      if (res.status() !== 200) throw new Error(`쿠팡 베스트 목록 ${res.status()}: ${list}`)
      const body = (await res.json()) as { rCode?: unknown; data?: { products?: CoupangProduct[] } }
      if (!rCodeOk(body)) throw new Error(`쿠팡 베스트 목록 오류: ${list}`)
      return Array.isArray(body.data?.products) ? body.data.products : []
    },
    async issue(product) {
      // 링크 생성 화면에서 다른 상품의 링크 생성 화면으로 바로 가면 화면이 새로 그리지 않아 요청이 안 나간다 — 검색 화면을 거친다
      await ensureSearchPage(page)
      await pause(2_000, 2_000)
      const response = page.waitForResponse(
        (res) => /\/api\/v1\/banner\/iframe\/url$/.test(new URL(res.url()).pathname) && res.request().method() === 'POST',
        { timeout: 30_000 },
      )
      await page.goto(linkGenerationUrl(product), { waitUntil: 'load', timeout: 60_000 })
      const res = await response
      if (res.status() !== 200) throw new Error(`쿠팡 링크 생성 ${res.status()}: ${product.productId}`)
      const body = (await res.json()) as { rCode?: unknown; data?: { shortUrl?: string } }
      const url = body.data?.shortUrl?.trim()
      if (!rCodeOk(body) || !url || !COUPANG_SHORT_URL.test(url)) {
        throw new Error(`쿠팡 링크 생성 응답에 단축 링크가 없습니다: ${JSON.stringify(body).slice(0, 160)}`)
      }
      return url
    },
    async close() {
      try {
        await session.close()
      } finally {
        release()
      }
    },
  }
}
