/**
 * 쿠팡파트너스 실적 — 날짜별 클릭·주문·매출·수익, 상품별 실적, 글별(꼬리표별) 실적 (2026-11-09 검토: 쿠팡글이 팔리는지 알 수 없었다).
 *
 * 2026-12-03 부터 Open API 로 받는다 (open-api.ts). 그 전에는 크롬으로 파트너스 리포트 화면을 열어 응답을 가로챘다.
 *   - GET /reports/commission → 날짜·subId 별 click·order·cancel·gmv·commission
 *   - GET /reports/orders → 주문 한 건씩 (상품 번호·이름·매출·수수료·subId)
 *
 * 주의: 쿠팡 계정은 네이버 블로그 자동화와 같이 쓴다. 날짜별 합계에는 블로그·프로필 링크 실적도 들어간다.
 * 링크 꼬리표(subId, posts.ts subIdFor)가 붙은 것만 Threads 쿠팡글의 실적이다 — 꼬리표별로 따로 둔다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { seoulDateKey, SQL_NOW } from '@/lib/time'
import { apiCommissionReport, apiOrderReport, coupangApiConfigured, type ApiCommissionRow, type ApiOrderRow } from './open-api'

export type DailyReport = { day: string; clicks: number; orders: number; gmv: number; commission: number }
export type ProductReport = { productId: number; title: string | null; clicks: number | null; orders: number; gmv: number; commission: number }
export type SubIdReport = DailyReport & { subId: string }

const REPORT_DAYS = 30

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)
/** yyyyMMdd → yyyy-MM-dd */
const dayOf = (v: string) => /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : v

/** 날짜·꼬리표 별 행을 날짜별 합계와 꼬리표별 행으로 나눈다 */
export function splitCommission(rows: ApiCommissionRow[]): { daily: DailyReport[]; bySubId: SubIdReport[] } {
  const daily = new Map<string, DailyReport>()
  const bySubId: SubIdReport[] = []
  for (const r of rows) {
    const day = dayOf(String(r.date ?? ''))
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const row = { day, clicks: num(r.click), orders: num(r.order), gmv: num(r.gmv), commission: num(r.commission) }
    const d = daily.get(day) ?? { day, clicks: 0, orders: 0, gmv: 0, commission: 0 }
    daily.set(day, { day, clicks: d.clicks + row.clicks, orders: d.orders + row.orders, gmv: d.gmv + row.gmv, commission: d.commission + row.commission })
    const subId = (r.subId ?? '').trim()
    if (subId) bySubId.push({ ...row, subId })
  }
  return { daily: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)), bySubId }
}

/** 주문 한 건씩을 상품별로 모은다 — 상품별 클릭은 API 가 주지 않는다 */
export function productsFromOrders(rows: ApiOrderRow[]): ProductReport[] {
  const out = new Map<number, ProductReport>()
  for (const r of rows) {
    const id = num(r.productId)
    if (!id) continue
    const p = out.get(id) ?? { productId: id, title: r.productName ?? null, clicks: null, orders: 0, gmv: 0, commission: 0 }
    out.set(id, { ...p, orders: p.orders + 1, gmv: p.gmv + num(r.gmv), commission: p.commission + num(r.commission) })
  }
  return [...out.values()]
}

function save(daily: DailyReport[], bySubId: SubIdReport[], products: ProductReport[], from: string, to: string): void {
  const db = getDb()
  db.transaction(() => {
    const day = db.prepare(`INSERT INTO coupang_daily_report(day, clicks, orders, gmv, commission, fetched_at)
      VALUES (@day, @clicks, @orders, @gmv, @commission, ${SQL_NOW})
      ON CONFLICT(day) DO UPDATE SET clicks=excluded.clicks, orders=excluded.orders, gmv=excluded.gmv,
        commission=excluded.commission, fetched_at=excluded.fetched_at`)
    for (const d of daily) day.run(d)
    db.prepare('DELETE FROM coupang_subid_report WHERE day >= ? AND day <= ?').run(from, to)
    const sub = db.prepare(`INSERT INTO coupang_subid_report(day, sub_id, clicks, orders, gmv, commission, fetched_at)
      VALUES (@day, @subId, @clicks, @orders, @gmv, @commission, ${SQL_NOW})
      ON CONFLICT(day, sub_id) DO UPDATE SET clicks=excluded.clicks, orders=excluded.orders, gmv=excluded.gmv,
        commission=excluded.commission, fetched_at=excluded.fetched_at`)
    for (const s of bySubId) sub.run(s)
    db.prepare('DELETE FROM coupang_product_report').run()
    const product = db.prepare(`INSERT INTO coupang_product_report(product_id, title, clicks, orders, gmv, commission, period_start, period_end, fetched_at)
      VALUES (@productId, @title, @clicks, @orders, @gmv, @commission, @from, @to, ${SQL_NOW})`)
    for (const p of products) product.run({ ...p, from, to })
  }).immediate()
}

/** 최근 30일 실적을 받아 저장한다. 몇 초 걸린다 */
export async function fetchCoupangReport(now = new Date()): Promise<{ ok: true; days: number; products: number } | { ok: false; error: string }> {
  const to = seoulDateKey(now)
  const from = seoulDateKey(new Date(now.getTime() - (REPORT_DAYS - 1) * 86_400_000))
  try {
    const { daily, bySubId } = splitCommission(await apiCommissionReport(from, to))
    const products = productsFromOrders(await apiOrderReport(from, to))
    save(daily, bySubId, products, from, to)
    const clicks = daily.reduce((n, d) => n + d.clicks, 0)
    const ours = bySubId.filter((s) => s.subId.startsWith('th')).reduce((n, s) => n + s.clicks, 0)
    logInfo('coupang', `쿠팡 실적 ${from}~${to}: 클릭 ${clicks} (Threads 쿠팡글 링크 ${ours}), 주문 ${daily.reduce((n, d) => n + d.orders, 0)}`)
    return { ok: true, days: daily.length, products: products.length }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    logWarn('coupang', `쿠팡 실적을 받지 못했습니다: ${error}`)
    return { ok: false, error }
  }
}

/** 하루 한 번 — 마지막으로 받은 지 20시간이 지났을 때만 (스케줄러 잡) */
export async function fetchCoupangReportIfDue(): Promise<void> {
  if (!coupangApiConfigured()) return
  const last = getDb().prepare('SELECT MAX(fetched_at) AS at FROM coupang_daily_report').get() as { at: string | null }
  if (last.at && Date.now() - Date.parse(last.at) < 20 * 3_600_000) return
  await fetchCoupangReport()
}

/* ── 화면 ──────────────────────────────────────────────── */

export type PostStats = { clicks: number; orders: number; commission: number }

/** 프로필 링크 꼬리표 (2026-12-03) — 프로필에 거는 링크를 이 꼬리표로 만들면 프로필에서 나온 클릭을 따로 센다 */
export const PROFILE_SUB_ID = 'thprofile'

export type CoupangPerformance = {
  days: (DailyReport & { posts: number })[]
  totals: { clicks: number; orders: number; gmv: number; commission: number }
  /** 그중 꼬리표가 붙은 Threads 쿠팡글 링크의 몫 (2026-12-03~ 링크부터) */
  ours: { clicks: number; orders: number; commission: number }
  /** 프로필 링크(꼬리표 thprofile)의 몫 */
  profile: { clicks: number; orders: number; commission: number }
  /** 일반글 밑 관련 링크(꼬리표 thr…)의 몫 */
  related: { clicks: number; orders: number; commission: number }
  fetchedAt: string | null
  /** 우리 쿠팡글 상품 중 주문이 난 것 */
  products: (ProductReport & { postId: number | null })[]
  /** 글별 실적 — 꼬리표로 잇는다 */
  byPost: Record<number, PostStats>
}

export function coupangPerformance(days = 30): CoupangPerformance {
  const db = getDb()
  const rows = db.prepare('SELECT day, clicks, orders, gmv, commission FROM coupang_daily_report ORDER BY day DESC LIMIT ?').all(days) as DailyReport[]
  // 그날 올라간 우리 쿠팡글 수 — 클릭이 쿠팡글을 올린 날 났는지 본다
  const posted = new Map((db.prepare(`SELECT date(published_at, '+9 hours') AS day, COUNT(*) AS n FROM posts
    WHERE kind='coupang' AND type='post' AND status='published' GROUP BY 1`).all() as { day: string; n: number }[]).map((r) => [r.day, r.n]))
  const list = rows.reverse().map((r) => ({ ...r, posts: posted.get(r.day) ?? 0 }))
  const totals = list.reduce((t, r) => ({ clicks: t.clicks + r.clicks, orders: t.orders + r.orders, gmv: t.gmv + r.gmv, commission: t.commission + r.commission }), { clicks: 0, orders: 0, gmv: 0, commission: 0 })
  const from = list[0]?.day ?? '0000-00-00'
  const subRows = db.prepare(`SELECT s.sub_id AS subId, c.post_id AS postId, SUM(s.clicks) AS clicks, SUM(s.orders) AS orders, SUM(s.commission) AS commission
    FROM coupang_subid_report s LEFT JOIN coupang_posts c ON c.sub_id=s.sub_id
    WHERE s.day >= ? AND s.sub_id LIKE 'th%' GROUP BY s.sub_id`).all(from) as { subId: string; postId: number | null; clicks: number; orders: number; commission: number }[]
  const sum = (list: typeof subRows) => list.reduce((t, r) => ({ clicks: t.clicks + r.clicks, orders: t.orders + r.orders, commission: t.commission + r.commission }), { clicks: 0, orders: 0, commission: 0 })
  const ours = sum(subRows.filter((r) => r.subId !== PROFILE_SUB_ID && !r.subId.startsWith('thr')))
  const profile = sum(subRows.filter((r) => r.subId === PROFILE_SUB_ID))
  const related = sum(subRows.filter((r) => r.subId.startsWith('thr')))
  const byPost: Record<number, PostStats> = {}
  for (const r of subRows) if (r.postId !== null) byPost[r.postId] = { clicks: r.clicks, orders: r.orders, commission: r.commission }
  const fetchedAt = (db.prepare('SELECT MAX(fetched_at) AS at FROM coupang_daily_report').get() as { at: string | null }).at
  const products = db.prepare(`SELECT r.product_id AS productId, r.title, r.clicks, r.orders, r.gmv, r.commission, c.post_id AS postId
    FROM coupang_product_report r LEFT JOIN coupang_posts c ON c.product_id=r.product_id
    ORDER BY r.commission DESC`).all() as (ProductReport & { postId: number | null })[]
  return { days: list, totals, ours, profile, related, fetchedAt, products, byPost }
}

/* ── 클릭률 — 무엇이 잘 눌리는지 (2026-12-03 적극 전략 ③) ──────────────── */

export type RateGroup = { key: string; label: string; posts: number; views: number; clicks: number; perK: number | null }

/** 꼬리표가 붙은 링크(2026-12-03~)만 센다. 조회는 본글의 마지막 지표, 클릭은 꼬리표 합계. 조회 1,000회당 클릭 */
type Tagged = { postId: number; angle: string | null; hook: string | null; photo: boolean; views: number; clicks: number }

function taggedPosts(): Tagged[] {
  return getDb().prepare(`SELECT c.post_id AS postId, c.angle, c.hook, (p.media_type<>'TEXT') AS photo,
      COALESCE((SELECT MAX(views) FROM post_metrics m WHERE m.post_id=c.post_id), 0) AS views,
      COALESCE((SELECT SUM(clicks) FROM coupang_subid_report s WHERE s.sub_id=c.sub_id), 0) AS clicks
    FROM coupang_posts c JOIN posts p ON p.id=c.post_id
    WHERE c.sub_id IS NOT NULL AND p.status='published'`).all()
    .map((r) => ({ ...(r as Tagged), photo: Boolean((r as { photo: number }).photo) }))
}

function group(rows: Tagged[], key: string, label: string): RateGroup {
  const views = rows.reduce((n, r) => n + r.views, 0)
  const clicks = rows.reduce((n, r) => n + r.clicks, 0)
  return { key, label, posts: rows.length, views, clicks, perK: views > 0 ? Math.round((clicks * 10_000) / views) / 10 : null }
}

const ANGLE_NAMES: Record<string, string> = { fashion: '패션', daily: '일상', crew: '승무원 경험' }

export function coupangClickRates(): { angles: RateGroup[]; photo: RateGroup[]; related: RateGroup } {
  const rows = taggedPosts()
  const angles = Object.entries(ANGLE_NAMES).map(([k, label]) => group(rows.filter((r) => r.angle === k), k, label)).filter((g) => g.posts)
  const photo = [group(rows.filter((r) => r.photo), 'photo', '사진 붙임'), group(rows.filter((r) => !r.photo), 'text', '글만')].filter((g) => g.posts)
  const rel = getDb().prepare(`SELECT r.post_id AS postId, COALESCE((SELECT MAX(views) FROM post_metrics m WHERE m.post_id=r.post_id), 0) AS views,
      COALESCE((SELECT SUM(clicks) FROM coupang_subid_report s WHERE s.sub_id=r.sub_id), 0) AS clicks
    FROM coupang_related r WHERE r.url IS NOT NULL`).all() as { views: number; clicks: number }[]
  const related = group(rel.map((r) => ({ postId: 0, angle: null, hook: null, photo: false, ...r })), 'related', '일반글 밑 관련 링크')
  return { angles, photo, related }
}

/**
 * 패션 몫을 클릭률로 조정한다 — 패션·비패션 모두 꼬리표 붙은 글이 5개 이상, 조회 합이 1,000 이상일 때만.
 * 패션이 1.5배 넘게 잘 눌리면 5개 중 4개, 0.67배 아래면 5개 중 2개, 그 사이면 기본 5개 중 3개.
 */
export function adaptiveFashionTurn(base: { take: number; of: number }): { turn: { take: number; of: number }; why: string | null } {
  const rows = taggedPosts()
  const f = group(rows.filter((r) => r.angle === 'fashion'), 'f', '')
  const o = group(rows.filter((r) => r.angle !== 'fashion'), 'o', '')
  if (f.posts < 5 || o.posts < 5 || f.views < 1000 || o.views < 1000 || f.perK === null || o.perK === null) return { turn: base, why: null }
  const ratio = o.perK === 0 ? (f.perK > 0 ? Infinity : 1) : f.perK / o.perK
  if (ratio >= 1.5) return { turn: { take: 4, of: 5 }, why: `패션 클릭률이 다른 쿠팡글의 ${ratio === Infinity ? '여러' : ratio.toFixed(1)}배라 5개 중 4개로` }
  if (ratio <= 0.67) return { turn: { take: 2, of: 5 }, why: `패션 클릭률이 다른 쿠팡글의 ${ratio.toFixed(1)}배라 5개 중 2개로` }
  return { turn: base, why: null }
}
