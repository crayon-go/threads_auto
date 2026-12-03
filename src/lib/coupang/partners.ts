/**
 * 쿠팡파트너스 상품 검색·베스트 목록·링크 생성 창구.
 *
 * 2026-12-03 부터 Open API 로 한다 (open-api.ts). 그 전에는 크롬으로 파트너스 화면을 열어 검색창에 치고
 * 화면이 받는 응답을 가로챘다 — 로그인·캡차·화면 변경에 자주 깨져서 바꿨다.
 * API 는 리뷰 수·평점·품절을 주지 않는다. 대신 쿠팡이 매긴 순위(rank)와 로켓배송 여부를 준다 (picker.ts popularity).
 */
import { apiBestCategory, apiDeeplink, apiDeeplinkUrl, apiGoldbox, apiSearch, type ApiProduct } from './open-api'

export type CoupangProduct = {
  productId: number
  /** 화면 시절 값 — API 는 주지 않는다 */
  itemId?: number
  vendorItemId?: number
  title: string
  image?: string
  discountRate?: number
  originPrice?: number
  salesPrice?: number
  /** 화면 시절 값 — API 는 리뷰 수·평점을 주지 않는다 */
  ratingAverage?: number
  ratingCount?: number
  badges?: string[]
  categoryName?: string
  /** 쿠팡이 매긴 순위 (1 부터). 검색은 검색 결과 순서, 베스트는 판매 순위 */
  rank?: number
  isSoldOut?: boolean
  isAdult?: boolean
  valid?: boolean
  filtered?: boolean
}

/**
 * 후보로 함께 보는 베스트 목록. 골드박스(오늘의 특가)와 카테고리 베스트 — API 는 카테고리마다 베스트를 준다.
 * (화면 시절의 '로켓프레시 베스트' 는 API 에 없다. 신선식품은 거의 고르지 않아 생활용품 베스트로 바꿨다)
 */
export const BEST_LISTS = {
  goldbox: '골드박스 특가',
  fashion: '여성패션 베스트',
  living: '생활용품 베스트',
  // 2026-12-03 넓힘 — 젊은 여성 팔로워가 누를 만한 분야. 수수료는 어느 분야든 3% 로 같다 (주문 실적 실측)
  beauty: '뷰티 베스트',
  sports: '스포츠·레저 베스트',
  home: '홈인테리어 베스트',
} as const
export type BestList = keyof typeof BEST_LISTS

const BEST_CATEGORY: Record<Exclude<BestList, 'goldbox'>, number> = { fashion: 1001, living: 1014, beauty: 1010, sports: 1017, home: 1015 }

/** 상품 고르기가 쓰는 쿠팡 창구. 테스트·mock 모드에서는 가짜를 꽂는다. */
export type CoupangClient = {
  search(keyword: string): Promise<CoupangProduct[]>
  /** 베스트 목록 — 많이 팔리는 순서 그대로 */
  discover?(list: BestList): Promise<CoupangProduct[]>
  /** 상품의 단축 링크 (https://link.coupang.com/a/…). subId 는 실적에서 어느 글의 링크인지 가르는 꼬리표 */
  issue(product: CoupangProduct, opts?: { subId?: string }): Promise<string>
  /** 쿠팡 페이지(골드박스 등)의 단축 링크 */
  issuePage?(coupangUrl: string, opts?: { subId?: string }): Promise<string>
  close(): Promise<void>
}

export const COUPANG_SHORT_URL = /^https:\/\/link\.coupang\.com\/a\/\w+$/

export function fromApi(p: ApiProduct, index: number): CoupangProduct {
  return {
    productId: p.productId,
    title: p.productName,
    image: p.productImage,
    salesPrice: p.productPrice,
    categoryName: p.categoryName,
    rank: p.rank ?? index + 1,
    badges: [...(p.isRocket ? ['ROCKET'] : []), ...(p.isFreeShipping ? ['FREE_SHIPPING'] : [])],
  }
}

/** Open API 로 검색·베스트·링크 생성 창구를 만든다. 열고 닫을 것이 없다 */
export async function openCoupangClient(): Promise<CoupangClient> {
  return {
    async search(keyword) {
      return (await apiSearch(keyword, 10)).map(fromApi)
    },
    async discover(list) {
      const rows = list === 'goldbox' ? await apiGoldbox() : await apiBestCategory(BEST_CATEGORY[list], 20)
      return rows.map(fromApi)
    },
    async issue(product, opts = {}) {
      const url = await apiDeeplink(product.productId, opts.subId)
      if (!COUPANG_SHORT_URL.test(url)) throw new Error(`쿠팡 단축 링크 모양이 다릅니다: ${url.slice(0, 80)}`)
      return url
    },
    async issuePage(coupangUrl, opts = {}) {
      const url = await apiDeeplinkUrl(coupangUrl, opts.subId)
      if (!COUPANG_SHORT_URL.test(url)) throw new Error(`쿠팡 단축 링크 모양이 다릅니다: ${url.slice(0, 80)}`)
      return url
    },
    async close() {},
  }
}
