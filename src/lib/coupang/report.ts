/**
 * 쿠팡파트너스 실적 — 날짜별 클릭·주문·매출·수익, 상품별 실적 (2026-11-09 검토: 쿠팡글이 팔리는지 알 수 없었다).
 *
 * 화면의 리포트가 부르는 API 를 그대로 쓴다 (실측 2026-11-09):
 *   - 기간별 리포트(#affiliate/ws/report/trend) → POST /api/v1/report/daily
 *       {filters:[{column:'startDate',value:[YYYY-MM-DD]},{column:'endDate',...}]} → data.units[] {key, clickCount, orderCount, gmv, commission}
 *   - 실적 상세(#affiliate/ws/report/performance-insight) → POST /api/v1/performance/product (page·filters 같음) → data.content[]
 * 직접 부르면 앱이 붙이는 x-token 을 흉내 내야 해서, 화면이 보내는 요청의 날짜만 바꿔 보낸다 (page.route).
 *
 * 주의: 쿠팡 계정은 네이버 블로그 자동화와 같이 쓴다. 날짜별 합계에는 블로그 실적도 들어간다.
 * 상품별 실적은 주문이 난 상품만 나온다 — 우리 쿠팡글의 상품 번호와 맞춰 본다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { seoulDateKey, SQL_NOW } from '@/lib/time'
import { acquireCoupangLock, openCoupangPartners } from './session'

export type DailyReport = { day: string; clicks: number; orders: number; gmv: number; commission: number }
export type ProductReport = { productId: number; title: string | null; clicks: number | null; orders: number; gmv: number; commission: number }

const REPORT_DAYS = 30
const DAILY = /\/api\/v1\/report\/daily$/
const PRODUCT = /\/api\/v1\/performance\/product$/

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** 상품별 실적 한 줄 — 응답 모양이 주문이 난 뒤에야 보여서, 흔한 필드 이름을 넓게 받는다 */
export function parseProductRow(row: Record<string, unknown>): ProductReport | null {
  const id = num(row.productId ?? row.product_id ?? (row.product as Record<string, unknown> | undefined)?.productId)
  if (!id) return null
  return {
    productId: id,
    title: typeof row.productName === 'string' ? row.productName : typeof row.title === 'string' ? row.title : null,
    clicks: row.clickCount === undefined ? null : num(row.clickCount),
    orders: num(row.orderCount ?? row.orders),
    gmv: num(row.gmv),
    commission: num(row.commission),
  }
}

export function parseDaily(body: unknown): DailyReport[] {
  const units = (body as { data?: { units?: Record<string, unknown>[] } })?.data?.units
  if (!Array.isArray(units)) throw new Error('쿠팡 기간별 리포트 응답 모양이 달라졌습니다.')
  return units.filter((u) => typeof u.key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(u.key as string)).map((u) => ({
    day: u.key as string, clicks: num(u.clickCount), orders: num(u.orderCount), gmv: num(u.gmv), commission: num(u.commission),
  }))
}

function save(daily: DailyReport[], products: ProductReport[], from: string, to: string): void {
  const db = getDb()
  db.transaction(() => {
    const day = db.prepare(`INSERT INTO coupang_daily_report(day, clicks, orders, gmv, commission, fetched_at)
      VALUES (@day, @clicks, @orders, @gmv, @commission, ${SQL_NOW})
      ON CONFLICT(day) DO UPDATE SET clicks=excluded.clicks, orders=excluded.orders, gmv=excluded.gmv,
        commission=excluded.commission, fetched_at=excluded.fetched_at`)
    for (const d of daily) day.run(d)
    db.prepare('DELETE FROM coupang_product_report').run()
    const product = db.prepare(`INSERT INTO coupang_product_report(product_id, title, clicks, orders, gmv, commission, period_start, period_end, fetched_at)
      VALUES (@productId, @title, @clicks, @orders, @gmv, @commission, @from, @to, ${SQL_NOW})`)
    for (const p of products) product.run({ ...p, from, to })
  }).immediate()
}

/** 최근 30일 실적을 받아 저장한다. 쿠팡 창을 열어 1분 안팎 걸린다. */
export async function fetchCoupangReport(now = new Date()): Promise<{ ok: true; days: number; products: number } | { ok: false; error: string }> {
  const to = seoulDateKey(now)
  const from = seoulDateKey(new Date(now.getTime() - (REPORT_DAYS - 1) * 86_400_000))
  const release = await acquireCoupangLock()
  let session
  try {
    session = await openCoupangPartners()
  } catch (e) {
    release()
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  const { page } = session
  try {
    // 화면이 보내는 요청의 기간만 바꾼다 (헤더·토큰은 화면이 만든 그대로)
    await page.route((url) => DAILY.test(url.pathname) || PRODUCT.test(url.pathname), async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { filters?: { column: string; value: string[] }[]; page?: { size: number; pageNumber: number } }
      for (const f of body.filters ?? []) {
        if (f.column === 'startDate') f.value = [from]
        if (f.column === 'endDate') f.value = [to]
      }
      if (body.page) body.page.size = 100
      await route.continue({ postData: JSON.stringify(body) })
    })
    const waitFor = (pattern: RegExp) => page.waitForResponse((res) => pattern.test(new URL(res.url()).pathname) && res.request().method() === 'POST', { timeout: 30_000 })

    const dailyRes = waitFor(DAILY)
    await page.goto('https://partners.coupang.com/#affiliate/ws/report/trend', { waitUntil: 'load', timeout: 60_000 })
    const daily = parseDaily(await (await dailyRes).json())

    const productRes = waitFor(PRODUCT)
    await page.goto('https://partners.coupang.com/#affiliate/ws/report/performance-insight', { waitUntil: 'load', timeout: 60_000 })
    const productBody = (await (await productRes).json()) as { data?: { content?: Record<string, unknown>[] } }
    const products = (productBody.data?.content ?? []).map(parseProductRow).filter((p): p is ProductReport => p !== null)

    save(daily, products, from, to)
    const clicks = daily.reduce((n, d) => n + d.clicks, 0)
    logInfo('coupang', `쿠팡 실적 ${from}~${to}: 클릭 ${clicks}, 주문 ${daily.reduce((n, d) => n + d.orders, 0)}`)
    return { ok: true, days: daily.length, products: products.length }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    logWarn('coupang', `쿠팡 실적을 받지 못했습니다: ${error}`)
    return { ok: false, error }
  } finally {
    await session.close().catch(() => {})
    release()
  }
}

/** 하루 한 번 — 마지막으로 받은 지 20시간이 지났을 때만 (스케줄러 잡) */
export async function fetchCoupangReportIfDue(): Promise<void> {
  const { getCoupangCredentialStatus } = await import('./credentials')
  if (!getCoupangCredentialStatus().saved) return
  const last = getDb().prepare('SELECT MAX(fetched_at) AS at FROM coupang_daily_report').get() as { at: string | null }
  if (last.at && Date.now() - Date.parse(last.at) < 20 * 3_600_000) return
  await fetchCoupangReport()
}

/* ── 화면 ──────────────────────────────────────────────── */

export type CoupangPerformance = {
  days: (DailyReport & { posts: number })[]
  totals: { clicks: number; orders: number; gmv: number; commission: number }
  fetchedAt: string | null
  /** 우리 쿠팡글 상품 중 주문이 난 것 */
  products: (ProductReport & { postId: number | null })[]
}

export function coupangPerformance(days = 30): CoupangPerformance {
  const db = getDb()
  const rows = db.prepare('SELECT day, clicks, orders, gmv, commission FROM coupang_daily_report ORDER BY day DESC LIMIT ?').all(days) as DailyReport[]
  // 그날 올라간 우리 쿠팡글 수 — 클릭이 쿠팡글을 올린 날 났는지 본다
  const posted = new Map((db.prepare(`SELECT date(published_at, '+9 hours') AS day, COUNT(*) AS n FROM posts
    WHERE kind='coupang' AND type='post' AND status='published' GROUP BY 1`).all() as { day: string; n: number }[]).map((r) => [r.day, r.n]))
  const list = rows.reverse().map((r) => ({ ...r, posts: posted.get(r.day) ?? 0 }))
  const totals = list.reduce((t, r) => ({ clicks: t.clicks + r.clicks, orders: t.orders + r.orders, gmv: t.gmv + r.gmv, commission: t.commission + r.commission }), { clicks: 0, orders: 0, gmv: 0, commission: 0 })
  const fetchedAt = (db.prepare('SELECT MAX(fetched_at) AS at FROM coupang_daily_report').get() as { at: string | null }).at
  const products = db.prepare(`SELECT r.product_id AS productId, r.title, r.clicks, r.orders, r.gmv, r.commission, c.post_id AS postId
    FROM coupang_product_report r LEFT JOIN coupang_posts c ON c.product_id=r.product_id
    ORDER BY r.commission DESC`).all() as (ProductReport & { postId: number | null })[]
  return { days: list, totals, fetchedAt, products }
}
