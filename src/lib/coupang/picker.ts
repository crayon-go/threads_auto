/**
 * 쿠팡글의 상품 고르기와 본문 쓰기.
 *
 * 후보는 두 군데서 모은다.
 * 1. 쿠팡 베스트 목록 — 골드박스(오늘의 특가)·여성패션 베스트·생활용품 베스트 (2026-11-10 추가, 순위가 곧 판매량. 12-03 Open API 로)
 * 2. AI 가 지금 계절·날씨·생활 흐름에 사람들이 많이 살 만한 검색어를 골라 쿠팡에서 검색한 결과 (가끔 승무원 경험과 엮는다)
 * 둘 다 품절·성인·리뷰 적음·평점 낮음·가격대 밖·효능을 말하게 되는 상품을 뺀다
 * 3. 리뷰 수와 평점으로 많이 팔린 상품부터 줄 세워 AI 가 하나를 고르고 같은 호출에서 글을 쓴다
 * 4. 고른 상품의 단축 링크를 만든다
 *
 * 사용자 결정 (2026-11-07)
 * - 페르소나의 '제품명 먼저 언급 금지' 는 쿠팡글에는 적용하지 않는다 (대가성을 밝힌 상품 소개글이다).
 * - 써 보지 않은 것을 써 봤다고 단정하지 않는다. 자동우산이 편하다는 것처럼 누구나 아는 장점은 말하되 살짝 모호하게.
 * - 첫 글은 글만. 상품 사진은 이어쓰기 링크의 카드로 보인다.
 *
 * 2026-11-22 사용자: 여성 패션 의류 비중을 높인다 ('fashion' 방향). 인물이 젊은 여성·전직 승무원이라 어울리고,
 * 스타일리시한 여성 모델이 입어 핏이 드러나는 상품 사진이 링크 카드에 뜨면 유입이 잘 될 거라는 판단.
 * 그래서 패션 방향에서는 후보의 대표 사진을 AI 에게 같이 보여 주고, 모델이 입은 사진인 상품을 먼저 고르게 한다.
 */
import sharp from 'sharp'
import { z } from 'zod'
import { logWarn } from '@/lib/activity-log'
import { generateStructured, withRetry, type ImageInput } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { getPersona, personaPrompt } from '@/lib/services/persona'
import { seoulDateKey, seoulParts } from '@/lib/time'
import { BEST_LISTS, type BestList, type CoupangClient, type CoupangProduct } from './partners'
import { seasonalNotes, timeOfDayNote } from './season'
import { takeTurn } from '@/lib/services/turns'
import { GOLDBOX_PAGE } from './open-api'
import { adaptiveFashionTurn } from './report'

export type CoupangAngle = 'crew' | 'daily' | 'fashion'

/** 후보가 어디서 왔는지 — 검색어, 또는 베스트 목록과 그 순위 */
export type Candidate = { keyword: string; product: CoupangProduct; best?: { list: BestList; rank: number } }

/** 상품 후보로 함께 보는 베스트 목록 (2026-11-10 사용자: 골드박스·카테고리별 베스트도 같이 쓰자) */
/**
 * 방향마다 보는 베스트 목록 (2026-12-03). 주문 실적을 보니 수수료는 링크한 상품이 아니라 클릭한 뒤 24시간 안에 산
 * 모든 물건에서 났다(9건 모두 다른 물건, 수수료율 모두 3%) — 그래서 많이 누를 만한 판매 상위 상품을 넓게 본다.
 */
export const BEST_BY_ANGLE: Record<CoupangAngle, BestList[]> = {
  fashion: ['fashion'],
  daily: ['goldbox', 'living', 'beauty', 'home', 'sports'],
  crew: ['living', 'beauty', 'sports'],
}

export type CoupangPick = {
  keyword: string
  product: CoupangProduct
  url: string
  /** 왜 이 상품인지 — 목록에서 사람이 본다 */
  reason: string
  angle: CoupangAngle
  /** 첫 줄 훅 종류 — 훅별 조회·댓글·클릭을 비교하려고 남긴다 */
  hook: CoupangHook
  text: string
  /** 링크에 붙인 꼬리표 — 실적에서 이 글의 클릭·주문을 가른다 */
  subId?: string
  /** 링크 이어쓰기에 같이 다는 '오늘 특가 모음'(골드박스) 링크. 못 만들면 없다 */
  extraUrl?: string
  /** 대표 사진을 본글 사진으로 써도 되는지 — 동양인 모델·일상 사진 (2026-12-04). 패션만 */
  photoOk?: boolean
}

/**
 * 첫 줄 훅 (2026-11-16 사용자). 쿠팡글 8개가 모두 "날씨·시기 → ~있으면 좋겠다 싶어서 찾아봄 → 링크는 댓글에 둘게요" 로
 * 시작하고 끝나, 피드에서 첫 줄만 보고 넘어갔다 (11월 평균 조회 115, 일반글 516 / 남이 단 댓글 0).
 * 글마다 하나를 돌려 쓰고, 최근에 쓴 훅은 피한다. 써 봤다고 단정하지 않는 규칙은 어떤 훅에서도 그대로다.
 */
export const COUPANG_HOOKS = {
  relate: {
    label: '공감 질문',
    guide: '첫 줄은 이 상품이 풀어 주는 불편을 겪는 사람에게 던지는 공감 질문이다 (예: "자려고 누웠는데 발만 얼음인 사람 나만 아니죠"). 날씨·시기는 이 질문 안에 녹인다.',
  },
  crew_tip: {
    label: '승무원 시절 팁',
    guide: '첫 줄은 승무원 시절이라 알게 된 요령을 예고한다 (예: "승무원들 캐리어에 거의 다 들어 있던 거 하나 있음"). 구체적인 사건은 지어내지 않고 배경 사실(시차·기내 건조함·오래 서 있기·캐리어 생활)만 쓴다.',
  },
  fact: {
    label: '의외의 사실',
    guide: '첫 줄은 이 물건이나 상황에 대한 짧은 의외의 사실·요령이다 (예: "고무장갑 손목 쪽이 먼저 찢어지는 데는 이유가 있더라"). 확인할 수 없는 수치, 의학적 효능은 쓰지 않는다.',
  },
  confess: {
    label: '사소한 고백',
    guide: '첫 줄은 이 물건과 관련된 사소하고 웃긴 자기 고백이다 (예: "김장철마다 반찬통 6개에 김치 나눠 담는 사람이 나예요"). 써 봤다는 고백이 아니라 불편을 겪는 고백이다.',
  },
  versus: {
    label: '비교·선택',
    guide: '첫 줄은 두 선택지를 놓고 묻는 질문이다 (예: "전기요 vs 전기장판, 자취방이면 뭐가 나을까"). 본문에서 이 상품 쪽 장점을 짧게 말하고, 끝에서 사람들 생각을 묻는다.',
  },
  // 2026-12-03 적극 전략 ④ — 선물 글은 받는 사람이 아니라 사는 사람이 누른다. 선물 시기(계절 달력에 '선물' 이 있을 때)에만 쓴다
  gift: {
    label: '선물 고르기',
    guide: '첫 줄은 누군가에게 줄 선물을 고르는 고민이다 (예: "연말에 동기들 선물 3만원 안쪽으로 뭐가 좋을까", "크리스마스 선물 고민하는 사람 손"). ' +
      '본문에서 이 상품이 선물로 왜 괜찮은지 짧게 말하고(받는 사람이 부담 없는지, 실용적인지), 끝에서 사람들은 뭘 주는지 묻는다. 가격 숫자는 쓰지 않는다.',
  },
} as const

export type CoupangHook = keyof typeof COUPANG_HOOKS
export const COUPANG_HOOK_KEYS = Object.keys(COUPANG_HOOKS) as CoupangHook[]

/**
 * 이번 글의 훅. 승무원 팁은 승무원 방향 글에만, 선물 고르기는 선물 시기에만. 최근 두 글에 쓴 훅은 (남은 것이 있으면) 피한다.
 * 선물 시기에는 최근 두 글에 선물 훅이 없으면 선물 훅을 쓴다 — 쿠팡글 셋에 하나꼴 (2026-12-03 적극 전략 ④)
 */
export function pickHook(angle: CoupangAngle, recentHooks: string[], random = Math.random, giftSeason = false): CoupangHook {
  if (giftSeason && !recentHooks.slice(0, 2).includes('gift')) return 'gift'
  const allowed = COUPANG_HOOK_KEYS.filter((h) => (angle === 'crew' || h !== 'crew_tip') && h !== 'gift')
  const fresh = allowed.filter((h) => !recentHooks.slice(0, 2).includes(h))
  const pool = fresh.length ? fresh : allowed
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))]
}

/** 여러 글에서 그대로 되풀이된 표현 — 광고 계정처럼 보이게 했다 */
const STALE_PHRASES = /있으면 좋겠다\s*싶|찾아봄|링크는 댓글에 둘게요|궁금한 사람 댓글에 링크/

/** 효능·건강을 말하게 되거나 SNS 에 올리기 곤란한 상품. 제목에 있으면 뺀다. */
// 속옷·수영복은 링크 카드 사진이 선정적으로 보일 수 있어 뺀다 (패션 방향을 넣으며 2026-11-22)
const BLOCKED_TITLE = /건강기능|영양제|비타민|유산균|프로바이오|오메가|콜라겐|다이어트\s*(약|보조|식품)|체지방|의약|의료기기|약국|한약|홍삼|보충제|단백질\s*쉐이크|성인|19금|콘돔|담배|전자담배|주류|소주|맥주|와인|위스키|복권|도박|총기|칼날|중고|리퍼|란제리|속옷|브라렛|브래지어|팬티|수영복|비키니|모노키니/

export const PICK_RULES = {
  minRatingCount: 100,
  /** 베스트 목록 상품의 리뷰 하한 (리뷰 수가 있을 때만) */
  minBestRatingCount: 30,
  minRating: 4.3,
  minPrice: 5_000,
  maxPrice: 120_000,
  /** 같은 상품을 다시 올리지 않는 기간 (일) */
  repeatDays: 60,
  /** AI 에게 보여 줄 후보 수 */
  shortlist: 12,
  /** 패션 검색 상품의 리뷰 하한 — 옷은 색·사이즈로 상품이 쪼개져 생활용품보다 리뷰가 적다 */
  minFashionRatingCount: 30,
}

/**
 * 걸러 낸 뒤 남은 상품인지 — 품절·성인·리뷰 적음·평점 낮음·가격대 밖·금지 상품군이면 뺀다.
 * Open API(2026-12-03~)는 리뷰 수·평점을 주지 않는다 — 값이 없으면 그 기준은 건너뛰고 쿠팡 순위로 줄 세운다 (popularity).
 * @param best 베스트 목록에서 온 상품 — 쿠팡이 많이 팔린다고 고른 것이라 리뷰 수는 덜 엄하게 본다 (있으면 30개 이상)
 */
export function eligible(p: CoupangProduct, recentIds: Set<number>, best = false, fashion = false): boolean {
  if (p.valid === false || p.isAdult || p.filtered || p.isSoldOut) return false
  if (recentIds.has(p.productId)) return false
  const minReviews = p.ratingCount === undefined ? 0 : best ? PICK_RULES.minBestRatingCount
    : fashion ? PICK_RULES.minFashionRatingCount : PICK_RULES.minRatingCount
  if ((p.ratingCount ?? 0) < minReviews) return false
  if (p.ratingAverage !== undefined && p.ratingAverage < PICK_RULES.minRating) return false
  const price = p.salesPrice ?? 0
  if (price < PICK_RULES.minPrice || price > PICK_RULES.maxPrice) return false
  return !BLOCKED_TITLE.test(p.title)
}

/**
 * 많이 팔린 순서 — 리뷰 수가 있으면 리뷰 수(판매량을 가장 잘 따라간다)와 평점, 없으면(Open API) 쿠팡이 매긴 검색 순위.
 * 로켓배송은 조금 더 얹고, 베스트 목록은 순위 자체가 판매량이라 상위일수록 더 얹는다 (1위 +2, 50위 +0.04).
 */
export function popularity(p: CoupangProduct, best?: { rank: number }): number {
  const rocket = p.badges?.some((b) => /ROCKET/.test(b)) ? 0.15 : 0
  const bestRank = best ? 2 * (1 - (best.rank - 1) / 50) : 0
  if (p.ratingCount === undefined && !best) {
    // 검색 순위 — 1위 +2, 10위 +0.2 (한 번에 10개까지 받는다)
    const searchRank = p.rank ? 2 * (1 - (Math.min(p.rank, 10) - 1) / 10) : 0
    return searchRank + rocket
  }
  const reviews = Math.log10(1 + (p.ratingCount ?? 0))
  const rating = (p.ratingAverage ?? 4.5) / 5
  return reviews * rating + rocket + bestRank
}

type Recent = { keywords: string[]; titles: string[]; ids: Set<number>; hooks: string[]; openers: string[]; closers: string[] }

/** 상품을 고를 때 보는 지금 상황 — 날짜·시기, 날씨, 글이 올라갈 시간대 */
export type PickContext = { postAt: Date; weather: string | null }

export function situation(ctx: PickContext): string {
  const dayKey = seoulDateKey(ctx.postAt)
  const local = seoulParts(ctx.postAt)
  const weekday = new Date(`${dayKey}T12:00:00+09:00`).getUTCDay()
  const weekend = weekday === 0 || weekday === 6
  const notes = seasonalNotes(dayKey)
  return [
    `## 지금 상황`,
    `- 글이 올라가는 때: ${dayKey} (${'일월화수목금토'[weekday]}요일) ${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')} — ${timeOfDayNote(local.hour * 60 + local.minute, weekend)}`,
    ctx.weather ? `- 날씨: ${ctx.weather}` : '',
    ...notes.map((n) => `- 시기: ${n}`),
  ].filter(Boolean).join('\n')
}

function recentPicks(): Recent {
  const rows = getDb().prepare(`SELECT keyword, title, product_id FROM coupang_posts
    WHERE julianday(created_at) >= julianday('now', ?) ORDER BY created_at DESC`)
    .all(`-${PICK_RULES.repeatDays} days`) as { keyword: string | null; title: string | null; product_id: number | null }[]
  // 훅·첫 줄은 기간과 상관없이 최근 글 몇 개만 본다 — 같은 틀이 되풀이되지 않게
  const lastPosts = getDb().prepare(`SELECT c.hook, p.text FROM coupang_posts c JOIN posts p ON p.id=c.post_id
    ORDER BY c.created_at DESC LIMIT 10`).all() as { hook: string | null; text: string | null }[]
  return {
    hooks: lastPosts.map((r) => r.hook ?? ''),
    openers: lastPosts.map((r) => (r.text ?? '').split('\n')[0].trim()).filter(Boolean),
    closers: lastPosts.map((r) => (r.text ?? '').trim().split('\n').at(-1)?.trim() ?? '').filter(Boolean),
    keywords: [...new Set(rows.map((r) => r.keyword).filter((k): k is string => Boolean(k)))].slice(0, 30),
    titles: rows.map((r) => r.title).filter((t): t is string => Boolean(t)).slice(0, 20),
    ids: new Set(rows.map((r) => r.product_id).filter((id): id is number => id !== null)),
  }
}

/**
 * 최근 쿠팡글의 링크 클릭 — 링크 꼬리표(subId)로 센다 (2026-12-03). 수익은 클릭에서 나오니(클릭 한 번 약 38원) 많이 눌린
 * 종류 쪽으로 기울게 AI 에게 보여 준다. 같은 상품을 다시 고르라는 뜻은 아니다. 기록이 없으면 빈 문자열.
 */
export function clickLines(): string {
  const rows = getDb().prepare(`SELECT c.keyword, c.title, c.angle, SUM(s.clicks) AS clicks, SUM(s.orders) AS orders
    FROM coupang_posts c JOIN coupang_subid_report s ON s.sub_id=c.sub_id
    WHERE julianday(c.created_at) >= julianday('now', '-30 days') GROUP BY c.post_id ORDER BY clicks DESC LIMIT 8`)
    .all() as { keyword: string | null; title: string | null; angle: string | null; clicks: number; orders: number }[]
  if (!rows.length) return ''
  return [
    '## 최근 쿠팡글 링크가 눌린 수 (많은 순) — 많이 눌린 종류와 비슷한 결의 상품을 더 고려한다. 같은 상품은 다시 고르지 않는다',
    ...rows.map((r) => `- 클릭 ${r.clicks}${r.orders ? ` · 주문 ${r.orders}` : ''} · ${r.angle ?? ''} · 검색어 ${r.keyword ?? '?'} · ${(r.title ?? '').slice(0, 40)}`),
  ].join('\n')
}

const KeywordPlan = z.object({
  // 3개 미만이면 쿠팡글을 일반글로 돌려 버렸다 (2026-11-12 #543) — 하나만 있어도 고를 수 있다
  keywords: z.array(z.object({ keyword: z.string().min(1).max(30), why: z.string().max(200) })).min(1).max(8),
})

const KEYWORD_SCHEMA = {
  type: 'object' as const,
  properties: {
    keywords: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '쿠팡 검색창에 그대로 칠 짧은 검색어 (2~12자). 브랜드명 없이 상품 종류로' },
          why: { type: 'string', description: '지금 이 검색어의 상품을 사람들이 살 만한 이유 한 줄' },
        },
        required: ['keyword', 'why'],
      },
    },
  },
  required: ['keywords'],
}

const ANGLE_GUIDE: Record<CoupangAngle, string> = {
  crew: '이번 글은 승무원 시절 경험과 엮는다. 비행·출장·여행 준비, 기내 건조함, 오래 서 있기, 시차, 캐리어 정리처럼 ' +
    '승무원이라 더 잘 아는 상황에서 쓸모 있는 생활용품을 고른다. 여행을 자주 가지 않는 사람도 일상에서 쓸 수 있으면 더 좋다.',
  daily: '이번 글은 지금 계절과 생활 흐름에 맞춘 일상 생활용품이다. 인물의 관심사(홈트, 러닝, 아침 루틴, 카페 작업, 산책)와 ' +
    '닿으면 좋지만, 관심사 밖이라도 지금 많은 사람이 찾는 물건이면 된다.',
  // 2026-12-02 사용자: 여성 몸매가 드러나는 상품 비중을 더 — 몸 라인이 드러나는 핏을 먼저, 헐렁한 옷은 뒤로
  fashion: '이번 글은 20~30대 여성 패션 의류다. 지금 계절에 입는 스타일리시한 옷 중 **몸에 붙어 라인이 드러나는 핏을 먼저** 고른다 ' +
    '(바디라인 니트 원피스, 골지·슬림 니트, 슬림 터틀넥, 슬림 슬랙스, 크롭 니트·가디건, 레깅스·요가복, 허리 라인이 들어간 아우터 같은 것). ' +
    '오버핏·박스핏처럼 헐렁한 기본템은 고르지 않는다. 속옷·수영복은 고르지 않는다.',
}

/**
 * 쿠팡글의 방향과 겨울 패딩 — 확률 대신 'N개 중 M개' 차례로 (2026-11-28 사용자, turns.ts).
 * - fashion: 쿠팡글 5개 중 3개는 여성 패션 (2026-11-22 사용자: 비중을 높인다 → 12-02 "몸매가 드러나는 상품 비중을 더", 2/5 → 3/5)
 * - crew: 패션이 아닌 쿠팡글 10개 중 3개는 승무원 경험과 엮는다 ("가끔"), 나머지는 일상
 * - padding: 겨울(11~2월) 패션 쿠팡글 10개 중 3개는 검색어 하나를 여성 패딩으로 ("적당히 살짝 섞으면").
 *   패딩은 옷보다 비싸 가격 기준도 그때만 넓힌다
 */
export const COUPANG_TURNS = {
  fashion: { take: 3, of: 5 },
  crew: { take: 3, of: 10 },
  padding: { take: 3, of: 10 },
} as const

const isWinter = (iso: string | Date) => {
  const month = Number(seoulDateKey(typeof iso === 'string' ? new Date(iso) : iso).slice(5, 7))
  return month >= 11 || month <= 2
}

/** 최근 쿠팡글의 방향과 패딩 여부 (최근 것부터) — 차례를 정하는 기록 */
export type CoupangTurnHistory = { angles: string[]; winterFashionPadding: boolean[] }

function coupangTurnHistory(): CoupangTurnHistory {
  const rows = getDb().prepare(`SELECT angle, keyword, title, created_at FROM coupang_posts ORDER BY created_at DESC, post_id DESC LIMIT 30`)
    .all() as { angle: string | null; keyword: string | null; title: string | null; created_at: string }[]
  return {
    angles: rows.map((r) => r.angle ?? ''),
    winterFashionPadding: rows.filter((r) => r.angle === 'fashion' && isWinter(r.created_at))
      .map((r) => /패딩/.test(`${r.keyword ?? ''} ${r.title ?? ''}`)),
  }
}

export function wantsPadding(ctx: PickContext, history: CoupangTurnHistory): boolean {
  return isWinter(ctx.postAt) && takeTurn(history.winterFashionPadding, COUPANG_TURNS.padding)
}

const PADDING_RULE = '- 이번에는 검색어 하나를 여성 패딩으로 넣는다 (숏패딩·경량패딩·롱패딩 중 지금 날씨에 맞는 것). ' +
  '허리 라인이 들어간 슬림핏처럼 입었을 때 태가 나는 쪽으로 고르고, 패딩은 10만원 안팎까지 괜찮다. 나머지 검색어는 패딩이 아닌 옷으로.'

/** 방향마다 검색어를 고르는 기준 — 생활용품 기준을 패션에 그대로 쓰면 "실용 생활용품" 만 나온다 */
const KEYWORD_RULES: Record<'goods' | 'fashion', string[]> = {
  goods: [
    '- 위 상황에서 지금 당장 필요해지는 것이 1순위다. 내일 비가 오면 우산·제습, 갑자기 추워지면 방한, 김장철이면 김장 도구처럼',
    '- 글이 올라가는 시간대에 그 사람이 하고 있을 일과 닿으면 더 좋다 (밤이면 잠자리·내일 준비, 점심이면 사무실·회사 생활)',
    '- 지금 시기(계절, 명절, 시험, 쇼핑 행사, 새 학기 같은 생활 흐름)에 수요가 큰 것',
    '- 1~5만원대에 망설임 없이 살 수 있는 실용 생활용품. 가격 비교를 오래 하는 고가 가전·가구는 피한다',
    '- 사진만 봐도 쓰임새가 바로 이해되는 것',
  ],
  fashion: [
    '- 지금 계절·날씨에 바로 꺼내 입을 여성 의류가 1순위다 (추워지면 니트·니트 원피스·아우터, 운동하는 사람에게는 레깅스·트레이닝 셋업)',
    '- 쿠팡 검색어는 "여성 바디라인 니트 원피스", "여성 슬림핏 터틀넥", "여성 골지 크롭 니트"처럼 여성 + 핏(슬림·바디라인·크롭·골지) + 종류로 구체적으로 쓴다 — 그래야 모델이 입은 사진의 상품이 나온다. "오버핏", "루즈핏" 은 검색어에 넣지 않는다',
    '- 지금 시기(연말 모임, 데이트, 여행, 새해 운동 같은 생활 흐름)에 입을 일이 생기는 옷',
    // 2026-12-04 사용자: 스튜디오·외국인 모델 사진이 인위적이다 — 국내 쇼핑몰의 데일리룩 사진이 많이 나오는 검색어로
    '- 국내 여성 쇼핑몰의 데일리룩처럼 동양인 모델이 일상에서 찍은 사진이 많이 나오게, 검색어 몇 개에는 "데일리" 를 넣는다 (예: "여성 데일리 골지 니트")',
    '- 1~6만원대에 부담 없이 사는 옷. 명품·고가 브랜드는 피한다',
  ],
}

async function planKeywords(angle: CoupangAngle, recent: Recent, ctx: PickContext, padding = false): Promise<string[]> {
  const prompt = [
    'Threads 에 쿠팡파트너스 상품 소개글을 올린다. 사람들이 실제로 많이 사고, 보자마자 "오 이거 필요했는데" 할 만한 상품의 쿠팡 검색어를 고른다.',
    '',
    situation(ctx),
    '',
    '## 고르는 기준',
    ...KEYWORD_RULES[angle === 'fashion' ? 'fashion' : 'goods'],
    ...(angle === 'fashion' && padding ? [PADDING_RULE] : []),
    '- 건강기능식품, 의약품, 의료기기, 다이어트 보조제, 화장품 효능처럼 효과를 말해야 팔리는 상품은 고르지 않는다',
    '- 성인용품, 주류, 담배는 고르지 않는다',
    '',
    '## 이번 방향',
    ANGLE_GUIDE[angle],
    '',
    recent.keywords.length ? `## 최근에 쓴 검색어 (겹치지 않게)\n${recent.keywords.join(', ')}` : '',
    recent.titles.length ? `## 최근에 올린 상품 (비슷한 것 피하기)\n${recent.titles.map((t) => `- ${t}`).join('\n')}` : '',
    clickLines(),
    '',
    '가장 잘 팔릴 것 같은 순서로 5개 내외를 준다.',
  ].filter((l) => l !== '').join('\n')
  const plan = await withRetry(() => generateStructured(prompt, KEYWORD_SCHEMA, KeywordPlan, {
    toolName: 'coupang_keywords',
    system: `아래 인물의 Threads 계정이다.\n\n${personaPrompt(getPersona())}`,
    maxTokens: 4096,
  }), 3, { patient: true })
  return plan.keywords.map((k) => k.keyword.trim()).filter(Boolean)
}

const Written = z.object({
  pick: z.number().int().min(0),
  reason: z.string().min(1).max(300),
  text: z.string().min(20).max(450),
  /** 고른 상품의 대표 사진을 본글 사진으로 써도 되는지 (패션만) — 동양인 모델·일상 사진일 때만 true */
  photo_ok: z.boolean().optional(),
})

const WRITE_SCHEMA = {
  type: 'object' as const,
  properties: {
    pick: { type: 'integer', description: '고른 상품의 번호 (후보 목록의 #)' },
    reason: { type: 'string', description: '이 상품을 고른 이유 한두 문장 (관리 화면에서 사람이 본다)' },
    text: { type: 'string', description: 'Threads 첫 글 본문' },
    photo_ok: { type: 'boolean', description: '패션 상품이면: 고른 상품의 대표 사진이 동양인 모델이 일상에서 찍은 자연스러운 사진이라 본글 사진으로 써도 되면 true. 스튜디오·인위적·외국인 모델이면 false' },
  },
  required: ['pick', 'reason', 'text'],
}

/** 쿠팡글에 넣을 이모지 수 (마지막 줄의 👇 는 세지 않는다) — 사용자 요청 2026-11-08 */
const MIN_EMOJI = 2

export function emojiCount(text: string): number {
  // 🏃‍♀️ 처럼 여러 글자로 된 이모지도 하나로 센다
  const graphemes = [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(text.replace(/👇/gu, ''))]
  return graphemes.filter((g) => /\p{Extended_Pictographic}/u.test(g.segment)).length
}

/** 다시 고쳐 쓰게 할 문제들. 빈 배열이면 그대로 쓴다 */
export function coupangTextProblems(text: string): string[] {
  const out: string[] = []
  const count = emojiCount(text)
  if (count < MIN_EMOJI) {
    out.push(`이모지가 ${count}개뿐이다 (마지막 줄의 👇 제외). 날씨·상황·상품에 맞는 이모지를 문장 끝이나 장점 줄 앞에 더해 ${MIN_EMOJI}~4개가 되게 한다. 한 줄에 두 개 넘게 몰지 않고, ✨ 💫 같은 장식용은 쓰지 않는다.`)
  }
  const stale = text.match(STALE_PHRASES)
  if (stale) out.push(`"${stale[0]}" 는 여러 글에서 되풀이된 표현이다. 같은 뜻을 다른 말로 바꾼다.`)
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length && !/[?？]/.test(lines[lines.length - 1])) {
    out.push('마지막 줄에 읽는 사람에게 묻는 짧은 질문이 없다. 링크가 댓글에 있다는 말은 두고, 같은 줄에 질문을 더한다.')
  }
  return out
}

const Emojified = z.object({ text: z.string().min(20).max(500) })
const EMOJI_SCHEMA = {
  type: 'object' as const,
  properties: { text: { type: 'string', description: '이모지를 더한 글 전체' } },
  required: ['text'],
}

function describe(c: Candidate, i: number): string {
  const p = c.product
  const source = c.best ? `[${BEST_LISTS[c.best.list]} ${c.best.rank}위] ` : `[검색: ${c.keyword}] `
  const rocket = p.badges?.some((b) => /ROCKET/.test(b)) ? ' · 로켓배송' : ''
  // Open API 는 리뷰·평점을 주지 않는다 — 있으면 보여 주고, 없으면 쿠팡 검색 순위를 보여 준다
  const quality = p.ratingCount !== undefined || p.ratingAverage !== undefined
    ? `평점 ${p.ratingAverage ?? '?'} · 리뷰 ${p.ratingCount?.toLocaleString('ko-KR') ?? 0}개`
    : !c.best && p.rank ? `쿠팡 검색 ${p.rank}위` : ''
  return `#${i} ${source}${p.title} | ${p.salesPrice?.toLocaleString('ko-KR') ?? '?'}원${p.discountRate ? ` (${p.discountRate}% 할인)` : ''}` +
    `${quality || rocket ? ` | ${[quality, rocket.replace(' · ', '')].filter(Boolean).join(' · ')}` : ''}`
}

/**
 * 패션 후보의 대표 사진 — 모델이 입은 사진인지 AI 가 보고 고르게 한다. 못 받은 사진은 빼고, 몇 번 후보의 사진인지 같이 돌려준다.
 * 쿠팡 썸네일(coupangcdn)은 212px 이라 492px 로 바꿔 받는다 (그 크기가 없으면 원래 주소로).
 * Open API 검색 결과의 사진은 ads-partners.coupang.com 주소다 (2026-12-03 실측).
 */
export async function candidatePhotos(candidates: Candidate[], fetcher: typeof fetch = fetch): Promise<{ images: ImageInput[]; index: number[] }> {
  const got = await Promise.all(candidates.map(async (c) => {
    const src = c.product.image
    if (!src || !/^https:\/\/(?:[a-z0-9.-]+\.coupangcdn\.com|ads-partners\.coupang\.com)\//.test(src)) return null
    for (const url of [src.replace('/212x212ex/', '/492x492ex/'), src]) {
      try {
        const res = await fetcher(url, { signal: AbortSignal.timeout(8000) })
        if (!res.ok) continue
        const jpeg = await sharp(Buffer.from(await res.arrayBuffer()), { limitInputPixels: 25_000_000 })
          .resize(492, 492, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer()
        return { base64: jpeg.toString('base64'), mediaType: 'image/jpeg' as const }
      } catch { /* 다음 주소로 */ }
    }
    return null
  }))
  const index = got.flatMap((img, i) => (img ? [i] : []))
  return { images: index.map((i) => got[i]!), index }
}

async function chooseAndWrite(candidates: Candidate[], angle: CoupangAngle, ctx: PickContext, hook: CoupangHook, recent: Pick<Recent, 'openers' | 'closers'>,
  photos: { images: ImageInput[]; index: number[] } = { images: [], index: [] }) {
  const persona = getPersona()
  const system = [
    '아래 인물로 한국어 Threads 글을 쓴다.',
    '',
    '## 인물',
    personaPrompt(persona),
    '',
    '## 이번 글에 대한 예외',
    '이 글은 쿠팡파트너스 상품 소개글이다. 대가성 문구와 링크는 이어쓰기 댓글에 따로 단다.',
    "그래서 인물 지침의 '특정 제품·브랜드를 먼저 언급하지 않는다', '협찬이나 광고처럼 보이지 않게' 는 이 글에 적용하지 않는다.",
    '과장하지 않는 담백한 말투, 홍보 말투 금지, 의학적 효능 금지는 그대로 지킨다.',
    '이모지는 일반글보다 많이 쓴다 — 쿠팡글은 이모지 2~4개가 들어가야 한다 (사용자 요청). 인물의 말투 지침보다 이 규칙이 우선이다.',
  ].join('\n')
  const prompt = [
    '아래 쿠팡 상품 중 이 계정 팔로워가 가장 많이 살 것 같은 것 하나를 고르고, 그 상품을 소개하는 Threads 첫 글을 쓴다.',
    '',
    situation(ctx),
    '',
    '리뷰가 많을수록, 쿠팡 검색 순위가 높을수록 많이 팔린 상품이다. [골드박스 특가]는 오늘 쿠팡이 크게 할인 중인 인기 상품, [○○ 베스트]는 그 분야에서 지금 가장 많이 팔리는 순위다. 수수료는 링크를 누른 사람이 24시간 안에 산 물건 전부에서 나온다 — 눌러 보고 싶어지는 상품이 가장 좋다.',
    '지금 시기에 맞고, 이 계정 팔로워(20~30대, 일상·운동·작업·여행에 관심)에게 어울리고, 쓰임새가 한눈에 이해되고, 가격 부담이 적은 것을 우선한다.',
    '신선식품은 상하기 쉬워 Threads 추천으로는 덜 사니, 고르려면 지금 시기에 딱 맞을 때만 고른다.',
    '',
    '## 방향',
    ANGLE_GUIDE[angle],
    '',
    '## 후보',
    ...candidates.map((c, i) => describe(c, i)),
    '',
    ...(angle === 'fashion' ? [
      '## 패션 상품 고르는 법',
      photos.images.length
        ? `- 후보의 대표 사진 ${photos.images.length}장이 이 글 앞에 붙어 있다. 순서대로 ${photos.index.map((i) => `#${i}`).join(', ')} 의 사진이다. 사진이 없는 후보는 제목만 보고 판단한다.`
        : '- 후보 사진을 받지 못했다. 제목만 보고 판단한다.',
      '- 대표 사진이 링크 카드로, 사진이 괜찮으면 본글 사진으로도 그대로 보인다. 스타일리시한 여성 모델이 직접 입고 있어 핏과 몸 라인이 예쁘게 드러나는 사진의 상품을 먼저 고른다. ' +
        '같은 조건이면 더 몸에 붙는 핏(바디라인·슬림·크롭)이 앞이고, 오버핏·박스핏으로 몸 라인이 가려지는 옷은 뒤로 미룬다.',
      // 2026-12-04 사용자: "상품 이미지가 너무 인위적이야. 외국인 사진이 별로야. 동양인 모델, 스튜디오 말고 일상 사진이 좋겠어"
      '- **동양인(한국인) 모델**의 사진을 먼저 고른다. 외국인 모델 사진은 뒤로 미룬다.',
      '- **일상에서 찍은 듯한 자연스러운 사진**(거리, 카페, 집, 거울 셀카처럼 생활 배경)을 먼저 고른다. ' +
        '흰·회색 단색 배경의 스튜디오 사진, 보정이 과해 인위적인 사진, 합성한 듯한 사진은 뒤로 미룬다.',
      '- 옷만 펼쳐 놓거나 걸어 둔 사진, 마네킹, 남성 모델, 글자가 가득한 광고 이미지인 상품은 뒤로 미룬다.',
      '- photo_ok: 고른 상품의 대표 사진이 동양인 모델이 일상 배경에서 찍은 자연스러운 사진이면 true, 스튜디오·인위적·외국인 모델·옷만 있는 사진이면 false. ' +
        'false 면 본글은 글만 올리고 사진은 링크 카드로만 보인다. 사진을 보지 못했으면 false.',
      '- 선정적으로 보이는 사진(속옷 차림, 과한 노출)은 고르지 않는다.',
      '',
    ] : []),
    '## 글 쓰는 법',
    '- 3~6줄. 피드에는 첫 한두 줄만 보인다 — 첫 줄만 읽고도 더 읽고 싶어져야 한다.',
    `- 첫 줄 (${COUPANG_HOOKS[hook].label}): ${COUPANG_HOOKS[hook].guide}`,
    '- 날씨·시기·시간대는 첫 줄의 주제가 아니라 재료다. "11월 들어서", "오늘 최저 몇 도", "날씨 봤는데" 처럼 날짜·날씨 보고로 시작하지 않는다. 날씨는 예보에 있는 것만 말한다.',
    '- 첫 두 줄은 상황과 공감이다. 상품명은 셋째 줄 이후에 처음 나온다 — 읽자마자 광고로 보이면 넘긴다.',
    angle === 'fashion'
      ? '- 상품의 장점 두세 가지를 짧게. 사진과 상품명으로 알 수 있는 핏, 소재, 코디(무엇이랑 입으면 예쁠지) 위주로.'
      : '- 상품의 장점 두세 가지를 짧게. 사진·상품명만 봐도 누구나 알 수 있는 장점 위주로.',
    '- 직접 써 봤다고 단정하지 않는다 ("써봤는데", "입어봤는데", "한 달째 쓰는 중" 금지). 대신 "이거 편하겠더라", "이런 게 은근 필요함", "~라서 좋아 보임" 처럼 살짝 모호하게.',
    angle === 'crew' ? '- 승무원 시절 이야기는 배경에 있는 사실(시차, 기내 건조함, 오래 서 있기, 캐리어 생활)만 쓴다. 구체적인 사건을 지어내지 않는다.' : '',
    angle === 'fashion' ? '- 승무원 시절 배경(유니폼 핏에 예민했던 것, 오래 서 있어도 편한 옷을 찾던 것)을 가끔 한 줄 섞어도 된다. 구체적인 사건은 지어내지 않는다.' : '',
    '- 상품명은 브랜드와 핵심 이름만 짧게 쓴다 (쿠팡 제목의 옵션, 용량, 색상 나열 금지).',
    '- 가격 숫자, 할인율, "최저가", "무조건 사세요", "대박", "강추" 를 쓰지 않는다. 가격은 바뀐다.',
    '- 마지막 줄은 읽는 사람에게 묻는 짧은 질문과, 링크가 댓글에 있다는 말을 한 줄에 자연스럽게 담고 👇 로 끝낸다. 댓글로 답하고 싶어지는 질문이어야 한다.',
    '  끝맺음 모양은 글마다 바꾼다 — 예시를 그대로 옮기지 않는다 (예: "다들 겨울에 발 어떻게 버텨요? 👇 댓글에 링크", "이거 말고 더 나은 거 있으면 알려줘요, 링크는 댓글 👇", "양말 신고 자는 파 vs 벗고 자는 파? 링크 댓글에 둠 👇").',
    '- 쓰지 않는 표현 (여러 글에서 그대로 되풀이돼 광고 계정처럼 보였다): "있으면 좋겠다 싶어서 찾아봄", "찾아봄", "링크는 댓글에 둘게요", "궁금한 사람 댓글에 링크 둠".',
    recent.openers.length ? `- 최근 쿠팡글의 첫 줄이다. 이것들과 비슷하게 시작하지 않는다:\n${recent.openers.slice(0, 8).map((o) => `  - ${o}`).join('\n')}` : '',
    recent.closers.length ? `- 최근 쿠팡글의 마지막 줄이다. 같은 말투로 끝내지 않는다:\n${recent.closers.slice(0, 5).map((o) => `  - ${o}`).join('\n')}` : '',
    '- 해시태그 금지. 가운데점(·) 금지.',
    // 사용자 요청 (2026-11-08): 쿠팡글은 이모지가 조금 더 있었으면 — 일반글보다 많이, 상품·상황에 맞는 것으로
    '- 이모지는 마지막 줄의 👇 말고 2~4개 넣는다. 날씨·상황·상품에 맞는 것(예: ☔ ❄️ 🧤 💧 🔥 🏃‍♀️ ✈️ 🛒 😮‍💨 🥹)을 문장 끝이나 장점 줄 앞에 둔다. 한 줄에 두 개 넘게 몰지 않고, 모든 줄에 붙이지도 않는다. ✨ 💫 같은 장식용은 쓰지 않는다.',
    '- 대가성 문구는 쓰지 않는다 (댓글에 따로 단다).',
  ].filter(Boolean).join('\n')
  const out = await withRetry(() => generateStructured(prompt, WRITE_SCHEMA, Written, {
    toolName: 'coupang_post', system, maxTokens: 4096, ...(photos.images.length ? { images: photos.images } : {}),
  }), 3, { patient: true })
  if (out.pick >= candidates.length) throw new Error(`AI 가 없는 후보 번호(${out.pick})를 골랐습니다.`)
  let text = out.text.trim()
  // 지시만으로는 인물의 담백한 말투에 밀려 👇 하나만 넣거나(2026-11-08), 익숙한 끝맺음으로 돌아가기도 한다 —
  // 걸리는 것이 있으면 한 번 고쳐 쓰게 하고, 고친 쪽이 덜 걸릴 때만 받는다
  const problems = coupangTextProblems(text)
  if (problems.length) {
    const fixed = await withRetry(() => generateStructured([
      '아래 Threads 글을 고친다. 내용·상품·말투는 그대로 두고 아래 문제만 고친다.',
      ...problems.map((p) => `- ${p}`),
      '',
      text,
    ].join('\n'), EMOJI_SCHEMA, Emojified, { toolName: 'coupang_emoji', system, maxTokens: 2048 }), 3, { patient: true })
    if (coupangTextProblems(fixed.text).length < problems.length) text = fixed.text.trim()
  }
  return { ...candidates[out.pick], reason: out.reason.trim(), text, photoOk: out.photo_ok === true }
}

/**
 * 상품을 고르고 글을 쓰고 링크를 만든다.
 * keyword 를 주면 그 검색어로만 찾는다 (쿠팡 메뉴의 수동 생성).
 */
export function pickAngle(history: Pick<CoupangTurnHistory, 'angles'>, fashionTurn: { take: number; of: number } = COUPANG_TURNS.fashion): CoupangAngle {
  // 패션 차례를 먼저 보고, 아니면 패션이 아닌 글 사이에서 승무원 차례를 본다
  if (takeTurn(history.angles.map((a) => a === 'fashion'), fashionTurn)) return 'fashion'
  return takeTurn(history.angles.filter((a) => a !== 'fashion').map((a) => a === 'crew'), COUPANG_TURNS.crew) ? 'crew' : 'daily'
}

export async function pickCoupangProduct(client: CoupangClient, opts: { keyword?: string; angle?: CoupangAngle; postAt?: Date; weather?: string | null; subId?: string } = {}): Promise<CoupangPick> {
  const ctx: PickContext = { postAt: opts.postAt ?? new Date(), weather: opts.weather ?? null }
  const turns = coupangTurnHistory()
  // 패션 몫은 쌓인 클릭률로 조정된다 (report.ts adaptiveFashionTurn — 데이터가 모자라면 기본 5개 중 3개)
  const angle: CoupangAngle = opts.angle ?? pickAngle(turns, adaptiveFashionTurn(COUPANG_TURNS.fashion).turn)
  const fashion = angle === 'fashion'
  const recent = recentPicks()
  // 검색어를 못 정해도 베스트 목록에서 고를 수 있다 — 검색어 한 번 실패로 쿠팡글을 버리지 않는다
  const keywords = opts.keyword?.trim() ? [opts.keyword.trim()] : await planKeywords(angle, recent, ctx, fashion && wantsPadding(ctx, turns)).catch((error) => {
    if (!client.discover) throw error
    logWarn('coupang', '검색어를 정하지 못해 쿠팡 베스트 목록에서만 고릅니다', { error: error instanceof Error ? error.message : String(error) })
    return [] as string[]
  })

  const seen = new Set<number>()
  const pool: Candidate[] = []
  const searched: string[] = []
  // 검색어를 정해 주지 않았으면 쿠팡 베스트 목록도 후보로 본다 — 많이 팔리는 순위가 그대로 있다
  if (!opts.keyword?.trim() && client.discover) {
    // 패션 방향은 여성패션 베스트만 — 골드박스·생활용품 베스트에서 오는 물건이 섞이지 않게
    for (const list of BEST_BY_ANGLE[angle]) {
      const found = await client.discover(list).catch(() => [] as CoupangProduct[])
      searched.push(`${BEST_LISTS[list]} ${found.length}개`)
      found.forEach((product, i) => {
        if (seen.has(product.productId) || !eligible(product, recent.ids, true)) return
        seen.add(product.productId)
        pool.push({ keyword: BEST_LISTS[list], product, best: { list, rank: i + 1 } })
      })
    }
  }
  for (const keyword of keywords.slice(0, 4)) {
    // 검색은 시간당 호출 수가 정해져 있다 — 한 번 실패해도 남은 검색어·베스트 목록으로 고른다
    const found = await client.search(keyword).catch((error) => {
      logWarn('coupang', `쿠팡 검색 실패 — 다른 검색어·베스트 목록으로 고릅니다: ${keyword}`, { error: error instanceof Error ? error.message : String(error) })
      return null
    })
    searched.push(found ? `${keyword} ${found.length}개` : `${keyword} 실패`)
    if (!found) continue
    for (const product of found) {
      if (seen.has(product.productId) || !eligible(product, recent.ids, false, fashion)) continue
      seen.add(product.productId)
      pool.push({ keyword, product })
    }
    if (pool.length >= PICK_RULES.shortlist * 2) break
  }
  if (!pool.length) throw new Error(`조건에 맞는 상품을 찾지 못했습니다 (검색: ${searched.join(', ')}). ${PICK_RULES.minPrice.toLocaleString('ko-KR')}~${PICK_RULES.maxPrice.toLocaleString('ko-KR')}원, 리뷰가 보이면 ${PICK_RULES.minRatingCount}개·평점 ${PICK_RULES.minRating} 이상만 고릅니다.`)

  // 검색 후보와 베스트 후보를 섞어 둘 다 보이게 한다 — 베스트가 순위 덤으로 자리를 다 차지하지 않게 반씩
  const byScore = (a: Candidate, b: Candidate) => popularity(b.product, b.best) - popularity(a.product, a.best)
  const fromBest = pool.filter((c) => c.best).sort(byScore)
  const fromSearch = pool.filter((c) => !c.best).sort(byScore)
  const half = Math.ceil(PICK_RULES.shortlist / 2)
  const shortlist = [...fromSearch.slice(0, fromBest.length ? half : PICK_RULES.shortlist), ...fromBest.slice(0, PICK_RULES.shortlist)]
    .slice(0, PICK_RULES.shortlist)
  const giftSeason = seasonalNotes(seoulDateKey(ctx.postAt)).some((n) => n.includes('선물'))
  const hook = pickHook(angle, recent.hooks, Math.random, giftSeason)
  const photos = fashion ? await candidatePhotos(shortlist).catch(() => ({ images: [], index: [] })) : undefined
  const chosen = await chooseAndWrite(shortlist, angle, ctx, hook, recent, photos)
  const tag = opts.subId ? { subId: opts.subId } : undefined
  const url = await client.issue(chosen.product, tag)
  // 수수료는 누른 뒤 24시간 안에 산 물건 전부에서 나온다 — 누를 거리를 하나 더 (2026-12-03). 못 만들어도 쿠팡글은 쓴다
  const extraUrl = client.issuePage ? await client.issuePage(GOLDBOX_PAGE, tag).catch((error) => {
    logWarn('coupang', '오늘 특가 모음 링크를 만들지 못해 상품 링크만 답니다', { error: error instanceof Error ? error.message : String(error) })
    return undefined
  }) : undefined
  return { keyword: chosen.keyword, product: chosen.product, url, reason: chosen.reason, angle, hook, text: chosen.text,
    photoOk: fashion && chosen.photoOk, ...(opts.subId ? { subId: opts.subId } : {}), ...(extraUrl ? { extraUrl } : {}) }
}
