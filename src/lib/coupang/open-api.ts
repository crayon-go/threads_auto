/**
 * 쿠팡파트너스 Open API (2026-12-03 사용자: API 를 쓸 수 있게 됐다 — 브라우저로 파트너스 화면을 조작하던 것을 바꾼다).
 * 설명서: https://partners.coupang.com/#help/open-api
 *
 * 키는 .env.local 의 COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY (git 에 올리지 않는다). 요청마다 HMAC 서명을 붙인다:
 *   Authorization: CEA algorithm=HmacSHA256, access-key={키}, signed-date={yyMMddTHHmmssZ, GMT}, signature={hex}
 *   서명할 문자열 = signed-date + METHOD + path + query(물음표 없이)
 *
 * 실측 (2026-12-03):
 *   - 검색 GET /products/search?keyword&limit(≤10) → data.productData[] {productId, productName, productPrice,
 *     productImage, productUrl, categoryName, keyword, rank, isRocket, isFreeShipping}. 리뷰 수·평점·품절은 없다.
 *   - 골드박스 GET /products/goldbox → data[] (같은 모양, 20개), 카테고리 베스트 GET /products/bestcategories/{id}?limit
 *   - 단축 링크 POST /deeplink {coupangUrls, subId} → data[] {originalUrl, shortenUrl, landingUrl}.
 *     상품 주소는 https://www.coupang.com/vp/products/{productId} — 이미 파트너스 주소(link.coupang.com/re/…)면 실패한다
 *   - 실적 GET /reports/{commission|orders|clicks}?startDate&endDate(yyyyMMdd) → data[] (날짜·subId 별)
 * 응답은 HTTP 200 이어도 rCode 가 '0' 이 아니면 실패다.
 */
import { createHmac } from 'node:crypto'

const HOST = 'https://api-gateway.coupang.com'
const BASE = '/v2/providers/affiliate_open_api/apis/openapi/v1'

export class CoupangApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message)
    this.name = 'CoupangApiError'
  }
}

/** 테스트가 가짜 응답을 꽂는다 */
let fetcher: typeof fetch = (...args) => fetch(...args)
export function setCoupangFetch(fn: typeof fetch | null): void {
  fetcher = fn ?? ((...args) => fetch(...args))
}

function keys(): { access: string; secret: string } | null {
  const access = process.env.COUPANG_ACCESS_KEY?.trim()
  const secret = process.env.COUPANG_SECRET_KEY?.trim()
  return access && secret ? { access, secret } : null
}

export function coupangApiConfigured(): boolean {
  return keys() !== null
}

/** 서명 시각 — yyMMdd'T'HHmmss'Z' (GMT) */
export function signedDate(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').slice(2, 15) + 'Z'
}

export function authorization(method: string, path: string, query: string, key: { access: string; secret: string }, now = new Date()): string {
  const date = signedDate(now)
  const signature = createHmac('sha256', key.secret).update(date + method + path + query).digest('hex')
  return `CEA algorithm=HmacSHA256, access-key=${key.access}, signed-date=${date}, signature=${signature}`
}

async function call<T>(method: 'GET' | 'POST', endpoint: string, params: Record<string, string> = {}, body?: unknown): Promise<T> {
  const key = keys()
  if (!key) throw new CoupangApiError('쿠팡파트너스 API 키가 없습니다. .env.local 에 COUPANG_ACCESS_KEY, COUPANG_SECRET_KEY 를 넣으세요.', 0, null)
  const path = BASE + endpoint
  const query = new URLSearchParams(params).toString()
  const res = await fetcher(HOST + path + (query ? `?${query}` : ''), {
    method,
    headers: { Authorization: authorization(method, path, query, key), 'Content-Type': 'application/json;charset=UTF-8' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let json: { rCode?: unknown; rMessage?: unknown; data?: unknown } | null = null
  try { json = JSON.parse(text) } catch { /* 아래에서 실패로 */ }
  const code = json?.rCode === undefined ? null : String(json.rCode)
  if (!res.ok || !json || (code !== null && code !== '0')) {
    const message = typeof json?.rMessage === 'string' && json.rMessage ? json.rMessage : text.slice(0, 160)
    throw new CoupangApiError(`쿠팡 API ${endpoint.split('?')[0]} 실패 (${res.status}${code ? ` · ${code}` : ''}): ${message}`, res.status, code)
  }
  return json.data as T
}

/** 상품 한 개 — 검색·골드박스·카테고리 베스트가 같은 모양이다 */
export type ApiProduct = {
  productId: number
  productName: string
  productPrice?: number
  productImage?: string
  productUrl?: string
  categoryName?: string
  keyword?: string
  rank?: number
  isRocket?: boolean
  isFreeShipping?: boolean
}

export async function apiSearch(keyword: string, limit = 10): Promise<ApiProduct[]> {
  const data = await call<{ productData?: ApiProduct[] }>('GET', '/products/search', { keyword, limit: String(Math.min(10, limit)) })
  return Array.isArray(data?.productData) ? data.productData : []
}

export async function apiGoldbox(): Promise<ApiProduct[]> {
  const data = await call<ApiProduct[]>('GET', '/products/goldbox')
  return Array.isArray(data) ? data : []
}

/** 카테고리 베스트 — 1001 여성패션, 1010 뷰티, 1012 식품, 1013 주방용품, 1014 생활용품, 1017 스포츠·레저 … */
export async function apiBestCategory(categoryId: number, limit = 20): Promise<ApiProduct[]> {
  const data = await call<ApiProduct[]>('GET', `/products/bestcategories/${categoryId}`, { limit: String(limit) })
  return Array.isArray(data) ? data : []
}

/** 쿠팡 주소(상품·골드박스·검색 페이지)의 단축 링크 (https://link.coupang.com/a/…). subId 는 실적에서 어느 글의 링크인지 가르는 꼬리표 */
export async function apiDeeplinkUrl(coupangUrl: string, subId?: string): Promise<string> {
  const data = await call<{ shortenUrl?: string }[]>('POST', '/deeplink', {}, { coupangUrls: [coupangUrl], ...(subId ? { subId } : {}) })
  const url = Array.isArray(data) ? data[0]?.shortenUrl?.trim() : undefined
  if (!url) throw new CoupangApiError(`쿠팡 단축 링크 응답이 비었습니다: ${coupangUrl}`, 200, null)
  return url
}

/** 상품 번호로 단축 링크 */
export function apiDeeplink(productId: number, subId?: string): Promise<string> {
  return apiDeeplinkUrl(`https://www.coupang.com/vp/products/${productId}`, subId)
}

/** 골드박스(오늘의 특가) 페이지 — 링크 이어쓰기에 '오늘 특가 모음' 으로 하나 더 단다 (2026-12-03) */
export const GOLDBOX_PAGE = 'https://www.coupang.com/np/goldbox'

/** 날짜·subId 별 클릭·주문·매출·수수료 */
export type ApiCommissionRow = { date: string; subId?: string; click?: number; order?: number; cancel?: number; gmv?: number; commission?: number }
/** 주문 한 건 */
export type ApiOrderRow = { date: string; subId?: string; orderId?: number; productId?: number; productName?: string; quantity?: number; gmv?: number; commission?: number }

const ymd = (day: string) => day.replace(/-/g, '')

export async function apiCommissionReport(from: string, to: string): Promise<ApiCommissionRow[]> {
  const data = await call<ApiCommissionRow[]>('GET', '/reports/commission', { startDate: ymd(from), endDate: ymd(to) })
  return Array.isArray(data) ? data : []
}

export async function apiOrderReport(from: string, to: string): Promise<ApiOrderRow[]> {
  const data = await call<ApiOrderRow[]>('GET', '/reports/orders', { startDate: ymd(from), endDate: ymd(to) })
  return Array.isArray(data) ? data : []
}
