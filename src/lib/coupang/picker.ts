/**
 * 쿠팡글의 상품 고르기와 본문 쓰기.
 *
 * 2026-12-13 대개편 (사용자): 계정을 쿠팡파트너스 전문으로 바꾼다. 인물은 생후 50일 딸을 둔 30대 IT 직장인 아빠.
 * 목표는 링크 클릭 — 많이 살 만한·누를 만한·요즘 유행하는 상품. 방향은 육아·산모(baby), 식품(food), 술안주(snack),
 * 셰프·연예인 이름이 걸린 음식과 맛집 밀키트(chef), 골드박스 오늘 특가(deal). **의류와 일반 생활용품은 고르지 않는다.**
 *
 * 후보는 두 군데서 모은다.
 * 1. 쿠팡 베스트 목록 — 골드박스(오늘의 특가)·출산유아동 베스트·식품 베스트 (순위가 곧 판매량)
 * 2. AI 가 이번 방향에 맞춰 고른 검색어(요즘 많이 사고 많이 누르는 것)로 쿠팡에서 검색한 결과
 *    날씨·시기는 보지 않는다 (2026-12-14 사용자: 별로 상관없다 — 개편 때 정한 방향·많이 팔리는 것만)
 * 둘 다 품절·성인·가격대 밖·효능을 말하게 되는 상품·의류·생활용품을 뺀다.
 * 3. 많이 팔린 순서로 줄 세워 후보 사진과 함께 AI 에게 보여 주고, AI 가 하나를 고르며 같은 호출에서 글과 후킹 이미지 구상을 쓴다
 * 4. 고른 상품의 단축 링크를 만든다 (이미지는 posts.ts 가 hook-image.ts 로 만든다)
 *
 * 써 보지 않은 것을 써 봤다고 단정하지 않는다 (2026-11-22, 공정위 추천·보증 심사지침). 대신 "찾아보고 비교했다".
 */
import sharp from 'sharp'
import { z } from 'zod'
import { logWarn } from '@/lib/activity-log'
import { generateStructured, withRetry, type ImageInput } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { usesBanmal } from '@/lib/services/content-quality'
import { getPersona, personaPrompt, personaSince } from '@/lib/services/persona'
import { recentScenes, usedSceneLines } from '@/lib/services/recent-post-topics'
import { seoulDateKey, seoulParts } from '@/lib/time'
import { BEST_LISTS, type BestList, type CoupangClient, type CoupangProduct } from './partners'
import { GOLDBOX_PAGE } from './open-api'
import { COUPANG_ANGLES, type CoupangAngle } from './angles'
import { chooseTopicTag, COUPANG_TAGS, topicTagRule } from '@/lib/topic-tags'

export { ANGLE_LABELS, COUPANG_ANGLES, type CoupangAngle } from './angles'

/**
 * 쿠팡글 10개 중 방향별 몫 (2026-12-13). 사용자가 인기 있다고 본 순서 — 유아용품, 식품, 술안주, 셰프·연예인 음식·맛집 밀키트.
 * 골드박스 특가는 그 사이에 하나씩. 최근 10개를 보고 몫보다 가장 모자란 방향을 고른다 (pickAngle).
 */
export const ANGLE_SHARE: Record<CoupangAngle, number> = { baby: 3, food: 2, snack: 2, chef: 2, deal: 1 }

/** 후보가 어디서 왔는지 — 검색어, 또는 베스트 목록과 그 순위 */
export type Candidate = { keyword: string; product: CoupangProduct; best?: { list: BestList; rank: number } }

/**
 * 방향마다 보는 베스트 목록. 수수료는 링크한 상품이 아니라 클릭한 뒤 24시간 안에 산 모든 물건에서 난다
 * (2026-12-03 주문 실적, 수수료율 모두 3%) — 그래서 많이 누를 만한 판매 상위 상품을 넓게 본다.
 */
export const BEST_BY_ANGLE: Record<CoupangAngle, BestList[]> = {
  baby: ['baby', 'goldbox'],
  food: ['food', 'goldbox'],
  snack: ['food'],
  chef: ['food'],
  deal: ['goldbox'],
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
  /** 후킹 이미지 구상 — 상품 사진을 바탕으로 어떤 장면을 만들지 (hook-image.ts 가 쓴다) */
  image: { concept: string; caption: string | null }
  /** 링크에 붙인 꼬리표 — 실적에서 이 글의 클릭·주문을 가른다 */
  subId?: string
  /** 링크 이어쓰기에 같이 다는 '오늘 특가 모음'(골드박스) 링크. 못 만들면 없다 */
  extraUrl?: string
  /** Threads 주제 태그 (2026-12-15) */
  topicTag?: string
  /** 링크 댓글에 붙이는 짧은 상품명과 아쉬운 점 (2026-12-14) */
  note: { name: string; downside: string | null }
  /** 리스트형(상품 셋) — 첫 상품이 product·url 이고, 셋 모두 여기 순서대로 */
  items?: ListItem[]
}

/** 리스트형 글의 상품 하나 */
export type ListItem = { keyword: string; product: CoupangProduct; url: string; name: string; downside: string | null }

/** 쿠팡글 형식 — 상품 하나, 또는 상품 셋을 번호 매겨 묶은 리스트형 (2026-12-14 사용자: 저장·리포스트가 잘 터진다) */
export type CoupangFormat = 'single' | 'list'

/** 리스트형은 쿠팡글 10개에 1개 — 앞선 9개가 모두 상품 하나였으면 이번이 리스트형 (쿠팡글이 9개 쌓이기 전에는 상품 하나) */
export function pickFormat(recentFormats: (string | null)[]): CoupangFormat {
  const last9 = recentFormats.slice(0, 9)
  return last9.length === 9 && !last9.includes('list') ? 'list' : 'single'
}

/** 링크 댓글에 쓰는 가격대 — 가격은 바뀌어서 숫자 대신 대략으로 (예: 23,900원 → 2만 원대) */
export function priceBand(price: number | undefined | null): string | null {
  if (!price || price <= 0) return null
  if (price < 10_000) return '1만 원 이하'
  return `${Math.floor(price / 10_000)}만 원대`
}

/**
 * 첫 줄 훅 (2026-11-16 사용자). 같은 틀로 시작하고 끝나면 피드에서 첫 줄만 보고 넘긴다.
 * 글마다 하나를 돌려 쓰고, 최근에 쓴 훅은 피한다. 써 봤다고 단정하지 않는 규칙은 어떤 훅에서도 그대로다.
 * 딸아빠 순간·비교표 아빠 훅은 2026-12-13 페르소나에 맞춘 것이다.
 */
export const COUPANG_HOOKS = {
  relate: {
    label: '공감 질문',
    guide: '첫 줄은 이 상품이 풀어 주는 불편을 겪는 사람에게 던지는 공감 질문이다 (예: "새벽 수유하고 나면 손목부터 시큰한 분 저만 아니죠", "퇴근하고 아기 재우면 밤 11시인 집 손").',
  },
  dad: {
    label: '딸아빠 순간',
    guide: '첫 줄은 딸을 키우거나 와이프를 챙기며 생긴 짧은 순간이다 (예: "딸이 처음으로 제 손가락을 꽉 잡은 날 깨달은 게 있어요", "와이프가 몸조리하는데 제가 할 수 있는 게 장보기뿐이더라고요"). 상품을 써 봤다는 이야기가 아니라 그 상품이 필요해진 순간이다.',
  },
  spec: {
    label: '비교표 아빠',
    guide: '첫 줄은 개발자 버릇대로 비교해 본 이야기를 예고한다 (예: "기저귀 고르다가 결국 엑셀 켰어요", "밀키트 리뷰 수 순서대로 정리해 봤는데요"). 비교한 내용은 상품명·후보 정보로 알 수 있는 것만 쓰고, 수치를 지어내지 않는다.',
  },
  fact: {
    label: '의외의 사실',
    guide: '첫 줄은 이 물건이나 상황에 대한 짧은 의외의 사실·요령이다 (예: "젖병 세정제 따로 쓰는 이유가 있더라고요"). 확인할 수 없는 수치, 의학적 효능은 쓰지 않는다.',
  },
  confess: {
    label: '사소한 고백',
    guide: '첫 줄은 이 물건과 관련된 사소하고 웃긴 초보 아빠 고백이다 (예: "기저귀 앞뒤 거꾸로 채운 사람 여기 있어요", "요리 못해서 주말마다 밀키트에 기대는 남편입니다"). 써 봤다는 고백이 아니라 불편을 겪는 고백이다.',
  },
  fit: {
    label: '추천·비추 대상',
    guide: '첫 줄은 이 상품이 맞지 않는 사람을 먼저 솔직하게 짚는다 (예: "요리하는 거 좋아하시면 이 밀키트는 굳이 안 사셔도 돼요", "아기가 벌써 뒤집기 시작했으면 이 바운서는 비추예요"). ' +
      '본문에서 대신 어떤 사람에게 맞는지와 그 이유를 짧게 말한다. 써 봤다고 하지 않고 상품 정보로 알 수 있는 이유만 쓴다. 다른 상품·브랜드를 깎아내리지 않는다. (2026-12-14 사용자: 솔직 비교·비추형이 광고 피로도를 줄인다)',
  },
  versus: {
    label: '비교·선택',
    guide: '첫 줄은 두 선택지를 놓고 묻는 질문이다 (예: "배달 vs 밀키트, 아기 재우고 먹을 땐 뭐가 나을까요"). 본문에서 이 상품 쪽 장점을 짧게 말하고, 끝에서 사람들 생각을 묻는다.',
  },
} as const

export type CoupangHook = keyof typeof COUPANG_HOOKS
export const COUPANG_HOOK_KEYS = Object.keys(COUPANG_HOOKS) as CoupangHook[]

/** 이번 글의 훅. 최근 두 글에 쓴 훅은 (남은 것이 있으면) 피한다 */
export function pickHook(recentHooks: string[], random = Math.random): CoupangHook {
  const fresh = COUPANG_HOOK_KEYS.filter((h) => !recentHooks.slice(0, 2).includes(h))
  const pool = fresh.length ? fresh : COUPANG_HOOK_KEYS
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))]
}

/** 여러 글에서 그대로 되풀이된 표현 — 광고 계정처럼 보이게 했다 */
const STALE_PHRASES = /있으면 좋겠다\s*싶|찾아봄|링크는 댓글에 둘게요|궁금한 사람 댓글에 링크|파(?:세요|예요)[,?，].{0,20}파(?:세요|예요)|😮‍💨/u
/**
 * 광고로 읽히는 말 (2026-12-18 진단). 개편 뒤 쿠팡글 28개 중 27개에 "장바구니", 21개에 로켓배송·검색 1위·베스트·특가가 들어갔고,
 * 조회가 첫날 33~50 에서 0~9 로 내려앉았다 — 같은 시간대 일상글은 65~1,209. 이런 말은 링크 댓글(상품명·가격대·아쉬운 점)에만 둔다
 */
const AD_PHRASES = /장바구니|로켓\s*배송|검색\s*\d+\s*위|베스트\s*\d+\s*위|판매\s*\d+\s*위|\d+\s*위라|특가|후기가\s*(?:제일|가장)\s*많|리뷰가\s*(?:제일|가장)\s*많/
/** 본문 길이 상한 — 잘 된 일상글은 평균 115자, 쿠팡글은 278자 덩어리였다 */
const MAX_COUPANG_CHARS = 200
/** 본문에서 링크가 댓글에 있다고 알리는 글의 몫 — 매 글 "링크 댓글 👇" 로 끝나 같은 틀로 보였다 (2026-12-18) */
export const LINK_HINT_SHARE = 1 / 3

/** 효능·건강을 말하게 되거나 SNS 에 올리기 곤란한 상품. 제목에 있으면 뺀다. */
const BLOCKED_TITLE = /건강기능|영양제|비타민|유산균|프로바이오|오메가|콜라겐|다이어트\s*(약|보조|식품)|체지방|의약|의료기기|약국|한약|홍삼|보충제|단백질\s*쉐이크|성인|19금|콘돔|담배|전자담배|주류|소주|맥주|와인|위스키|막걸리|복권|도박|총기|칼날|중고|리퍼|란제리|속옷|브라렛|브래지어|팬티|수영복|비키니|모노키니/
/** 의류 (2026-12-13 사용자: 의외로 의류는 잘 안 본다 — 뺀다). 아기 옷·내복도 의류다 */
const CLOTHING_TITLE = /티셔츠|맨투맨|후드티|후드\s*집업|니트|가디건|원피스|스커트|치마|바지|팬츠|슬랙스|청바지|레깅스|자켓|재킷|점퍼|패딩|코트|조끼|베스트\s*(여성|남성|아동)|내복|잠옷|파자마|우주복|바디슈트|양말|스타킹|신발|운동화|부츠|구두|샌들|모자|비니/
/** 일반 생활용품 (사용자: 정말 특이하거나 후킹되지 않으면 어렵다 — 뺀다). 육아·주방(밀키트 조리)은 아니다 */
const LIVING_TITLE = /세제|섬유유연제|휴지|화장지|키친타월|롤\s*티슈|미용\s*티슈|청소기|걸레|빗자루|수납함|정리함|옷걸이|행거|방향제|탈취제|제습제|건전지|전구|멀티탭|우산|슬리퍼|이불|베개|매트리스|커튼|러그/
/** 골드박스에서 건너뛰는 분야 (상품 categoryName) — 의류·생활용품·홈인테리어·뷰티 */
const SKIP_CATEGORY = /패션|의류|잡화|생활용품|홈인테리어|뷰티|화장품|자동차|문구|도서/

const BABY_TITLE = /아기|유아|신생아|영아|육아|기저귀|분유|젖병|수유|이유식|출산|산모|임산부|베이비/

/** 제목만 보고 뺄 상품인가. 술안주는 '맥주 안주' 처럼 술 이름이 붙어도 안주라 괜찮고, 팬티형 기저귀는 기저귀다 */
export function blockedTitle(title: string): boolean {
  let t = title
  if (/안주/.test(t)) t = t.replace(/소주|맥주|와인|위스키|막걸리|주류/g, '')
  if (/기저귀/.test(t)) t = t.replace(/팬티|팬츠/g, '')
  if (/(우주복|바디슈트)\s*(건조대|걸이)/.test(t)) return false
  // 아기 베개·유아 이불처럼 육아용품은 생활용품 낱말이 있어도 육아 방향이다 (옷은 아기 옷도 뺀다)
  return BLOCKED_TITLE.test(t) || CLOTHING_TITLE.test(t) || (LIVING_TITLE.test(t) && !BABY_TITLE.test(t))
}

export const PICK_RULES = {
  minRatingCount: 100,
  /** 베스트 목록 상품의 리뷰 하한 (리뷰 수가 있을 때만) */
  minBestRatingCount: 30,
  minRating: 4.3,
  minPrice: 5_000,
  /** 육아 가전(바운서·젖병소독기·분유포트)이 10만원대라 넓혔다 (2026-12-13) */
  maxPrice: 200_000,
  /** 같은 상품을 다시 올리지 않는 기간 (일) */
  repeatDays: 60,
  /** AI 에게 보여 줄 후보 수 */
  shortlist: 12,
}

/**
 * 걸러 낸 뒤 남은 상품인지 — 품절·성인·리뷰 적음·평점 낮음·가격대 밖·금지 상품군·의류·생활용품이면 뺀다.
 * Open API(2026-12-03~)는 리뷰 수·평점을 주지 않는다 — 값이 없으면 그 기준은 건너뛰고 쿠팡 순위로 줄 세운다 (popularity).
 * @param best 베스트 목록에서 온 상품 — 쿠팡이 많이 팔린다고 고른 것이라 리뷰 수는 덜 엄하게 본다 (있으면 30개 이상)
 */
export function eligible(p: CoupangProduct, recentIds: Set<number>, best = false): boolean {
  if (p.valid === false || p.isAdult || p.filtered || p.isSoldOut) return false
  if (recentIds.has(p.productId)) return false
  const minReviews = p.ratingCount === undefined ? 0 : best ? PICK_RULES.minBestRatingCount : PICK_RULES.minRatingCount
  if ((p.ratingCount ?? 0) < minReviews) return false
  if (p.ratingAverage !== undefined && p.ratingAverage < PICK_RULES.minRating) return false
  const price = p.salesPrice ?? 0
  if (price < PICK_RULES.minPrice || price > PICK_RULES.maxPrice) return false
  // 아기 칫솔처럼 육아용품이 '생활용품' 으로 올 때가 있다 — 제목에 육아 낱말이 있으면 분야로 거르지 않는다
  if (p.categoryName && SKIP_CATEGORY.test(p.categoryName) && !/출산|유아|식품/.test(p.categoryName) && !BABY_TITLE.test(p.title)) return false
  return !blockedTitle(p.title)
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

/** scenes: 최근 2주 일상글·쿠팡글의 장면 (recent-post-topics.ts) */
type Recent = { scenes: string[]; keywords: string[]; titles: string[]; ids: Set<number>; hooks: string[]; openers: string[]; closers: string[] }

/** 상품을 고를 때 보는 지금 상황 — 글이 올라갈 요일·시간대만 (날씨·시기는 2026-12-14 에 뺐다) */
export type PickContext = { postAt: Date }

/** 글이 올라갈 시간대에 사람들이 하고 있을 일 — 글의 첫 상황을 잡는 데 쓴다 */
export function timeOfDayNote(minuteOfDay: number, weekend: boolean): string {
  const hour = Math.floor(minuteOfDay / 60)
  if (hour < 10) return weekend ? '주말 아침 — 늦잠 자고 느긋하게 폰 보는 시간' : '아침 출근길 — 짧게 훑어보는 시간'
  if (hour < 14) return weekend ? '주말 낮 — 외출 준비나 집안일 하는 시간' : '점심시간 — 밥 먹으며 폰 보는 시간'
  if (hour < 18) return weekend ? '주말 오후 — 나들이·카페 시간' : '오후 업무 중 — 잠깐 쉬는 시간'
  if (hour < 21) return '퇴근 뒤 저녁 — 저녁 먹고 쉬는 시간'
  return '밤 — 씻고 누워서 폰 보는 시간'
}

export function situation(ctx: PickContext): string {
  const dayKey = seoulDateKey(ctx.postAt)
  const local = seoulParts(ctx.postAt)
  const weekday = new Date(`${dayKey}T12:00:00+09:00`).getUTCDay()
  const weekend = weekday === 0 || weekday === 6
  return [
    `## 지금 상황`,
    `- 글이 올라가는 때: ${'일월화수목금토'[weekday]}요일 ${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')} — ${timeOfDayNote(local.hour * 60 + local.minute, weekend)}`,
  ].join('\n')
}

function recentPicks(): Recent {
  const rows = getDb().prepare(`SELECT keyword, title, product_id, items_json FROM coupang_posts
    WHERE julianday(created_at) >= julianday('now', ?) ORDER BY created_at DESC`)
    .all(`-${PICK_RULES.repeatDays} days`) as { keyword: string | null; title: string | null; product_id: number | null; items_json: string | null }[]
  // 리스트형 글의 둘째·셋째 상품도 다시 고르지 않는다
  const listed = rows.flatMap((r) => {
    try { return r.items_json ? (JSON.parse(r.items_json) as { productId?: number; title?: string }[]) : [] } catch { return [] }
  })
  // 훅·첫 줄은 기간과 상관없이 최근 글 몇 개만 본다 — 같은 틀이 되풀이되지 않게
  // 페르소나를 정한 뒤(persona_since) 글의 첫 줄·끝 줄만 본보기로 넣는다
  const lastPosts = getDb().prepare(`SELECT c.hook, p.text FROM coupang_posts c JOIN posts p ON p.id=c.post_id
    WHERE julianday(c.created_at) >= julianday(?) ORDER BY c.created_at DESC LIMIT 10`).all(personaSince()) as { hook: string | null; text: string | null }[]
  return {
    scenes: recentScenes(),
    hooks: lastPosts.map((r) => r.hook ?? ''),
    openers: lastPosts.map((r) => (r.text ?? '').split('\n')[0].trim()).filter(Boolean),
    closers: lastPosts.map((r) => (r.text ?? '').trim().split('\n').at(-1)?.trim() ?? '').filter(Boolean),
    keywords: [...new Set(rows.map((r) => r.keyword).filter((k): k is string => Boolean(k)))].slice(0, 30),
    titles: [...rows.map((r) => r.title), ...listed.map((i) => i.title)].filter((t): t is string => Boolean(t)).slice(0, 20),
    ids: new Set([...rows.map((r) => r.product_id), ...listed.map((i) => i.productId ?? null)].filter((id): id is number => typeof id === 'number')),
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
          keyword: { type: 'string', description: '쿠팡 검색창에 그대로 칠 짧은 검색어 (2~20자). 이번 방향의 규칙대로' },
          why: { type: 'string', description: '지금 이 검색어의 상품을 사람들이 살 만한 이유 한 줄' },
        },
        required: ['keyword', 'why'],
      },
    },
  },
  required: ['keywords'],
}

/** 방향마다 무엇을 고르는지 — 검색어와 상품 고르기에 같이 넣는다 */
const ANGLE_GUIDE: Record<CoupangAngle, string> = {
  baby: '이번 글은 신생아·영아(0~12개월) 육아용품이나 산모 산후용품이다. 기저귀·물티슈·젖병·젖병 세정제·수유쿠션·아기띠·힙시트·바운서·속싸개·' +
    '아기 로션·손톱깎이·체온계·젖병소독기·분유포트·분유·이유식 용기·아기 욕조·모빌·치발기, 산모 방석·산후 회복용품처럼 ' +
    '아기를 키우는 집이면 누구나 찾는 것. 인물이 지금 딸을 키우고 와이프 산후조리를 챙기는 중이라 가장 자연스러운 방향이다. 아기 옷은 고르지 않는다.',
  food: '이번 글은 사람들이 많이 사는 식품이다. 대용량·가성비 식품, 간편식·냉동식품, 집밥 반찬, 간식, 과일·선물세트, 커피·음료처럼 ' +
    '자주 사는 것. 인물이 장보기 담당이라 퇴근길 장보기·냉장고 채우기 이야기와 닿는다.',
  snack: '이번 글은 술안주다. 냉동 곱창·막창·닭발·족발·보쌈·순대·마른안주·육포·노가리·치즈·소시지·감바스·어묵탕·나초처럼 ' +
    '집에서 맥주·소주 한잔할 때 데우거나 뜯기만 하면 되는 안주. 인물이 아기 재우고 맥주 한 캔 하는 게 낙이다. 술 자체는 고르지 않는다.',
  chef: '이번 글은 유명 셰프·연예인 이름이 걸린 음식이나 유명 맛집·노포가 파는 밀키트다. 셰프·방송인 이름이 붙은 간편식, ' +
    '맛집 이름이 붙은 밀키트·탕·찌개·곱창전골·떡볶이처럼 "그 집 맛을 집에서" 로 누르고 싶어지는 것. 인물이 요리를 못해서 주말 저녁은 밀키트다.',
  deal: '이번 글은 쿠팡 골드박스(오늘의 특가)에서 지금 할인 중인 인기 상품이다. 식품·육아·주방·소형가전 중에서 고른다. ' +
    '"오늘만 이 가격" 이라 지금 누를 이유가 있는 것. 의류·뷰티·생활용품은 고르지 않는다.',
}

/** 모든 방향에 걸리는 고르는 기준 */
const KEYWORD_RULES = [
  '- 지금 사람들이 실제로 많이 사고 많이 누르는 것이 1순위다. 요즘 유행하는 것, 리뷰가 많이 쌓인 스테디셀러, SNS 에서 화제인 것',
  '- 계절·날씨·명절 같은 시기는 따지지 않는다. 요즘 꾸준히 많이 팔리는 것이 먼저다 (2026-12-14 사용자)',
  '- 사진만 봐도 무엇인지 바로 알고 먹고 싶거나 갖고 싶어지는 것',
  '- 의류·신발·잡화, 세제·휴지·수납 같은 일반 생활용품은 고르지 않는다 (2026-12-13 사용자: 잘 안 본다)',
]

const recentFormatRows = () => (getDb().prepare(`SELECT format FROM coupang_posts ORDER BY created_at DESC, post_id DESC LIMIT 10`)
  .all() as { format: string | null }[]).map((r) => r.format)

const recentAngleRows = () => (getDb().prepare(`SELECT angle FROM coupang_posts ORDER BY created_at DESC, post_id DESC LIMIT 10`)
  .all() as { angle: string | null }[]).map((r) => r.angle ?? '')

/**
 * 이번 쿠팡글의 방향 — 이번 글까지 넣은 최근 10개에서 몫(ANGLE_SHARE)보다 가장 모자란 방향. 같으면 몫이 큰 쪽, 그래도 같으면 무작위.
 * 바로 앞 글과 같은 방향은 다른 방향이 똑같이 모자랄 때 뒤로 민다.
 */
export function pickAngle(history: { angles: string[] }, random = Math.random): CoupangAngle {
  // 최근 9개 + 이번 1개 = 10개 구간에서 몫을 맞춘다 — 어느 연속 10개를 잘라도 3:2:2:2:1 이 된다
  const recent = history.angles.slice(0, 9)
  const total = Object.values(ANGLE_SHARE).reduce((a, b) => a + b, 0)
  const slots = recent.length + 1
  const scored = COUPANG_ANGLES.map((angle) => ({
    angle,
    deficit: (ANGLE_SHARE[angle] / total) * slots - recent.filter((a) => a === angle).length - (recent[0] === angle ? 0.01 : 0),
    tie: random(),
  }))
  scored.sort((a, b) => b.deficit - a.deficit || ANGLE_SHARE[b.angle] - ANGLE_SHARE[a.angle] || a.tie - b.tie)
  return scored[0].angle
}

async function planKeywords(angle: CoupangAngle, recent: Recent, ctx: PickContext): Promise<string[]> {
  const prompt = [
    'Threads 에 쿠팡파트너스 상품 소개글을 올린다. 사람들이 실제로 많이 사고, 보자마자 "오 이거 누르고 싶다" 할 만한 상품의 쿠팡 검색어를 고른다.',
    '',
    situation(ctx),
    '',
    '## 이번 방향',
    ANGLE_GUIDE[angle],
    '',
    '## 고르는 기준',
    ...KEYWORD_RULES,
    angle === 'chef'
      ? '- 이번 방향은 셰프·방송인·맛집 이름이 검색어에 들어가도 된다 (예: "셰프 이름 + 메뉴", "맛집 이름 + 밀키트"). 실제로 쿠팡에서 팔리는 이름만 쓴다'
      : '- 검색어는 상품 종류로 쓴다 (예: "신생아 기저귀", "냉동 곱창", "대용량 견과"). 브랜드 이름은 아주 유명한 것만',
    '- 건강기능식품, 의약품, 의료기기, 다이어트 보조제처럼 효과를 말해야 팔리는 상품은 고르지 않는다',
    '- 성인용품, 술, 담배는 고르지 않는다',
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
  // 상품 하나면 [n], 리스트형이면 [a, b, c]
  picks: z.array(z.number().int().min(0)).min(1).max(3),
  names: z.array(z.string().min(1).max(40)).min(1).max(3),
  downsides: z.array(z.string().max(80)).max(3).optional(),
  reason: z.string().min(1).max(300),
  text: z.string().min(20).max(450),
  image_concept: z.string().min(10).max(600),
  image_caption: z.string().max(40).optional(),
  topic_tag: z.string().max(50).optional(),
})

const WRITE_SCHEMA = {
  type: 'object' as const,
  properties: {
    picks: { type: 'array', items: { type: 'integer' }, description: '고른 상품의 번호 (후보 목록의 #). 상품 하나면 하나, 리스트형이면 본문에 나오는 순서대로 셋' },
    names: { type: 'array', items: { type: 'string' }, description: 'picks 와 같은 순서로, 링크 댓글에 쓸 짧은 상품명 (브랜드 + 핵심 이름, 옵션·용량 나열 없이)' },
    downsides: { type: 'array', items: { type: 'string' }, description: 'picks 와 같은 순서로, 링크 댓글에 쓸 아쉬운 점 한 줄 (아래 "링크 댓글" 기준). 마땅한 것이 없으면 빈 문자열' },
    reason: { type: 'string', description: '이 상품을 고른 이유 한두 문장 (관리 화면에서 사람이 본다)' },
    text: { type: 'string', description: 'Threads 첫 글 본문' },
    image_concept: { type: 'string', description: '본문과 같이 올릴 후킹 이미지의 장면 — 고른 상품 사진을 바탕으로 어떤 장면을 만들지 한국어 2~4문장 (아래 "후킹 이미지" 기준)' },
    image_caption: { type: 'string', description: '이미지 위에 크게 넣을 한국어 문구 (공백 포함 4~14자). 글자 없이 장면만으로 충분하면 빈 문자열' },
    topic_tag: { type: 'string', description: 'Threads 주제 태그 한 낱말 (아래 "주제 태그" 목록에서)' },
  },
  required: ['picks', 'names', 'reason', 'text', 'image_concept'],
}

/**
 * 쿠팡글에 넣는 이모지 상한 (👇 는 세지 않는다). 2026-11-08 에는 2~4개를 바랐지만, 2026-12-18 부터 일상글처럼 쓰기로 해
 * 잘 된 일상글만큼 0~2개로 줄였다
 */
const MAX_EMOJI = 2

export function emojiCount(text: string): number {
  // 🏃‍♀️ 처럼 여러 글자로 된 이모지도 하나로 센다
  const graphemes = [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(text.replace(/👇/gu, ''))]
  return graphemes.filter((g) => /\p{Extended_Pictographic}/u.test(g.segment)).length
}

/** 다시 고쳐 쓰게 할 문제들. 빈 배열이면 그대로 쓴다 */
export function coupangTextProblems(text: string, opts: { list?: boolean } = {}): string[] {
  // 리스트형은 번호 줄 셋이 더 붙는다
  const maxChars = opts.list ? MAX_COUPANG_CHARS + 80 : MAX_COUPANG_CHARS
  const out: string[] = []
  const count = emojiCount(text)
  if (count > MAX_EMOJI) {
    out.push(`이모지가 ${count}개다 (👇 제외). 일상글처럼 ${MAX_EMOJI}개 이하만 남긴다.`)
  }
  const stale = text.match(STALE_PHRASES)
  if (stale) out.push(`"${stale[0]}" 는 여러 글에서 되풀이된 표현이다. 같은 뜻을 다른 말로 바꾸거나 뺀다.`)
  const ad = text.match(AD_PHRASES)
  if (ad) out.push(`"${ad[0]}" 는 광고로 읽히는 말이다. 본문에서 빼고 (그런 정보는 링크 댓글에 따로 붙는다), 문장이 어색해지면 상황 이야기로 바꾼다.`)
  if ([...text].length > maxChars) out.push(`글이 ${[...text].length}자로 길다. 상품 설명을 줄여 ${maxChars}자 안쪽으로 줄인다.`)
  // 2026-12-13 대개편: 반말 금지 — 다정한 딸아빠 해요체
  if (usesBanmal(text)) out.push('반말로 끝나는 문장이 있다. 모든 문장을 부드러운 해요체(~요, ~죠, ~네요)로 끝낸다.')
  // 링크가 댓글에 있다는 말이 질문 다음 줄에 올 수 있어 마지막 두 줄을 본다
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length && !lines.slice(-2).some((l) => /[?？]/.test(l))) {
    out.push('끝에 읽는 사람에게 묻는 짧은 질문이 없다. 마지막 줄에 이 상황에 대한 질문을 더한다.')
  }
  return out
}

const Emojified = z.object({ text: z.string().min(20).max(500) })
const EMOJI_SCHEMA = {
  type: 'object' as const,
  properties: { text: { type: 'string', description: '고친 글 전체' } },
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
 * 후보의 대표 사진 — 후킹 이미지가 이 사진에서 나오니 AI 가 사진을 보고 고르게 한다. 못 받은 사진은 빼고, 몇 번 후보의 사진인지 같이 돌려준다.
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

async function chooseAndWrite(candidates: Candidate[], angle: CoupangAngle, ctx: PickContext, hook: CoupangHook, recent: Pick<Recent, 'openers' | 'closers' | 'scenes'>,
  photos: { images: ImageInput[]; index: number[] } = { images: [], index: [] }, format: CoupangFormat = 'single', linkHint = true) {
  const list = format === 'list'
  const persona = getPersona()
  const system = [
    '아래 인물로 한국어 Threads 글을 쓴다.',
    '',
    '## 인물',
    personaPrompt(persona),
    '',
    '## 이번 글에 대한 예외',
    '이 글은 쿠팡파트너스 상품 소개글이다. 대가성 문구와 링크는 이어쓰기 댓글에 따로 단다.',
    // 2026-12-18 사용자 결정: 광고 티 나는 쿠팡글은 조회가 0~9 로 묻혔다 — 같은 시간대 일상글은 65~1,209
    '피드에서는 이 인물의 일상글처럼 읽혀야 한다. 글의 대부분은 딸·와이프와 있었던 순간과 고민이고, 상품은 그 이야기 끝에 한 번만 가볍게 나온다. 상품을 숨기지는 않지만 설명하거나 권하지 않는다. 홍보 말투("여러분~", "무조건 사세요") 금지.',
    '말투는 인물의 다정한 해요체 그대로다. 반말 금지. 의학적 효능 금지.',
    `이모지는 일상글처럼 0~${MAX_EMOJI}개.`,
  ].join('\n')
  const prompt = [
    list
      ? '아래 쿠팡 상품 중 이 계정을 보는 사람이 많이 누르고 살 것 같은 것 셋을 골라, 한 글에 번호를 매겨 묶어 소개하는 리스트형 Threads 첫 글과 함께 올릴 후킹 이미지를 구상한다. 셋은 같은 상황에 같이 쓰이거나 같이 고민하는 것끼리 묶는다 (같은 상품의 다른 옵션 셋은 안 된다).'
      : '아래 쿠팡 상품 중 이 계정을 보는 사람이 가장 많이 누르고 살 것 같은 것 하나를 고르고, 그 상품을 소개하는 Threads 첫 글과 함께 올릴 후킹 이미지를 구상한다.',
    '',
    situation(ctx),
    '',
    '리뷰가 많을수록, 쿠팡 검색 순위가 높을수록 많이 팔린 상품이다. [골드박스 특가]는 오늘 쿠팡이 크게 할인 중인 인기 상품, [○○ 베스트]는 그 분야에서 지금 가장 많이 팔리는 순위다. 수수료는 링크를 누른 사람이 24시간 안에 산 물건 전부에서 나온다 — 눌러 보고 싶어지는 상품이 가장 좋다.',
    '이 계정을 보는 사람: 육아 중인 2030 부모, 곧 부모가 될 사람, 맞벌이 직장인, 야식·집밥·밀키트를 좋아하는 사람. 요즘 많이 팔리고, 사진만 봐도 갖고 싶거나 먹고 싶어지고, 가격 부담이 적은 것을 우선한다.',
    '의류·신발·잡화와 세제·휴지·수납 같은 일반 생활용품은 후보에 있어도 고르지 않는다.',
    '',
    '## 방향',
    ANGLE_GUIDE[angle],
    '',
    '## 후보',
    ...candidates.map((c, i) => describe(c, i)),
    '',
    photos.images.length
      ? `후보의 대표 사진 ${photos.images.length}장이 이 글 앞에 붙어 있다. 순서대로 ${photos.index.map((i) => `#${i}`).join(', ')} 의 사진이다. 사진이 먹음직스럽거나 한눈에 들어오는 상품이 후킹 이미지로도 잘 된다. 사진이 없는 후보는 제목만 보고 판단한다.`
      : '후보 사진을 받지 못했다. 제목만 보고 판단한다.',
    '',
    ...usedSceneLines(recent.scenes),
    '',
    '## 글 쓰는 법',
    ...(list ? [
      // 2026-12-14 사용자: "써보고 정착한 ○○ 꿀템 3가지" 형식이 저장·리포스트가 잘 터진다. 써 보지 않았으니 '비교해서 고른' 으로
      '- 리스트형이다. 5~8줄. 첫 줄은 무엇을 몇 개 골랐는지 한눈에 보이는 제목 한 줄이다 (예: "새벽 수유 버티게 해 주는 것들 3가지, 리뷰 뒤져서 골랐어요", "아기 재우고 맥주 한 캔, 데우기만 하면 되는 안주 3개"). ' +
        '"써 보고 정착한", "정착템", "인생템" 은 쓰지 않는다 — 써 보지 않았다.',
      '- 둘째 줄은 왜 골랐는지 짧은 상황 한 줄.',
      '- 그다음 "1.", "2.", "3." 으로 한 줄씩 — 상품 핵심 이름과 고른 이유 한 마디. 상품 순서는 picks 순서와 같다.',
    ] : [
      // 2026-12-18: 잘 된 일상글은 평균 115자, 한 줄에 한 문장. 쿠팡글은 278자 덩어리였다
      `- 일상글처럼 짧게 쓴다. 한 줄에 한 문장, 4~7줄, 전체 ${MAX_COUPANG_CHARS}자 안쪽. 이야기가 바뀌는 곳에 빈 줄 하나. 피드에는 첫 한두 줄만 보인다 — 첫 줄만 읽고도 더 읽고 싶어져야 한다.`,
      `- 첫 줄 (${COUPANG_HOOKS[hook].label}): ${COUPANG_HOOKS[hook].guide}`,
    ]),
    '- 날짜·날씨·계절 이야기는 하지 않는다 ("12월 들어서", "요즘 추워서" 금지). 시간대는 첫 줄의 재료로만 쓴다.',
    ...(list ? [] : [
      '- 앞의 대부분은 그 순간의 이야기다 (있었던 일, 웃긴 장면, 고민). 상품명은 셋째 줄 이후에 한 번만 나온다.',
      '- 상품 이야기는 한두 줄. 장점은 사진·상품명으로 알 수 있는 것 한 가지만, 이야기에 이어지게 (예: "그래서 데우기만 하면 되는 곱창 하나 찾아 놨어요").',
    ]),
    '- 직접 써 봤다고 단정하지 않는다 ("써봤는데", "먹어봤는데", "우리 딸이 쓰는 중", "한 달째 쓰는 중" 금지). 대신 "찾아 놨어요", "괜찮아 보이더라고요", "이런 게 은근 필요하더라고요" 처럼.',
    '- 상품명은 브랜드와 핵심 이름만 짧게 쓴다 (쿠팡 제목의 옵션, 용량, 색상 나열 금지). 셰프·맛집 이름이 상품의 핵심이면 그 이름은 쓴다.',
    '- 광고로 읽히는 말은 본문에 쓰지 않는다 — 상품 정보는 링크 댓글에 따로 붙는다: "장바구니", "로켓배송", "검색 1위", "베스트 N위", "판매 1위", "특가", "후기·리뷰가 제일 많더라고요", 가격 숫자, 할인율, "최저가", "무조건 사세요", "대박", "강추". 골드박스 상품이면 "오늘 할인하더라고요" 정도만.',
    '- 마지막 줄은 이 상황에 대해 진짜 궁금한 짧은 질문이다 — 상품을 고르라는 질문이 아니라 사람들이 자기 이야기를 하고 싶어지는 질문 (예: "다들 아기 재우고 나면 바로 주무세요, 뭐라도 드세요?", "첫째 때 이런 거 누가 알려 주셨어요?"). ' +
      '"A파세요, B파세요?" 모양으로 끝내지 않는다.',
    linkHint
      ? '- 질문 뒤에 링크가 댓글에 있다는 말을 짧게 붙인다. 최근 글과 다른 말로 (👇 는 붙여도 되고 안 붙여도 된다).'
      : '- 이번 글은 링크 이야기를 본문에 쓰지 않는다. 링크는 바로 밑 댓글에 달린다 — 매 글 "링크 댓글 👇" 로 끝나 같은 틀로 보였다.',
    '- 쓰지 않는 표현 (여러 글에서 그대로 되풀이돼 광고 계정처럼 보였다): "있으면 좋겠다 싶어서 찾아봄", "찾아봄", "링크는 댓글에 둘게요", "궁금한 사람 댓글에 링크 둠", 😮‍💨.',
    recent.openers.length ? `- 최근 쿠팡글의 첫 줄이다. 이것들과 비슷하게 시작하지 않는다:\n${recent.openers.slice(0, 8).map((o) => `  - ${o}`).join('\n')}` : '',
    recent.closers.length ? `- 최근 쿠팡글의 마지막 줄이다. 같은 말투로 끝내지 않는다:\n${recent.closers.slice(0, 5).map((o) => `  - ${o}`).join('\n')}` : '',
    '- 해시태그 금지. 가운데점(·) 금지.',
    `- 이모지는 👇 말고 0~${MAX_EMOJI}개. 넣는다면 상황에 맞는 것 하나(예: 🍼 🥹 🍺 😂)를 문장 끝에. ✨ 💫 같은 장식용은 쓰지 않는다.`,
    '- 대가성 문구는 쓰지 않는다 (댓글에 따로 단다).',
    '',
    // 2026-12-15 사용자: 태그도 달아 유입을 늘린다 (topic-tags.ts)
    '## 주제 태그 (topic_tag)',
    `- ${topicTagRule(COUPANG_TAGS[angle])}`,
    '',
    // 2026-12-14 사용자: 첫 답글에 제품명·가격대·단점 1줄 + 링크
    '## 링크 댓글 (names, downsides)',
    '- 본글 밑 첫 댓글에 대가성 문구와 링크를 달고, 상품마다 짧은 상품명·가격대·아쉬운 점 한 줄을 같이 붙인다. 가격대는 앱이 붙인다.',
    '- 아쉬운 점은 상품명·후보 정보·사진으로 알 수 있는 것만 담백하게 (예: "한 팩 양이 적어서 금방 써요", "데우는 데 10분은 걸려요", "2인분이라 넉넉하진 않아요", "부피가 좀 커요"). ' +
      '리뷰를 본 것처럼 지어내지 않고, 써 봤다고 하지 않는다. 해요체. 마땅한 것이 없으면 빈 문자열.',
    '',
    // 2026-12-13 사용자: 상품 내용에 기반한 후킹 이미지를 하나 만들어 본문과 같이 올린다. 이미지가 후킹 요소가 되게
    '## 후킹 이미지 (image_concept, image_caption)',
    list
      ? '- 고른 세 상품의 실제 대표 사진을 나란히 붙인 사진을 바탕으로 이미지 모델이 새 장면을 만든다. 세 상품 모두 모양·색·포장·라벨은 사진 그대로 두고, 한 장면에 나란히 놓는다.'
      : '- 고른 상품의 실제 대표 사진을 바탕으로 이미지 모델이 새 장면을 만든다. 상품의 모양·색·포장·라벨은 사진 그대로 두고 배경·연출·소품만 바꾼다.',
    '- 피드를 내리다 손이 멈추게 하는 것이 목적이다. 상품이 화면 가운데 크게, 쓰이는 순간이나 먹고 싶어지는 순간이 한눈에 보이게 구상한다.',
    '- 방향별로 잘 되는 장면 (그대로 베끼지 말고 상품에 맞게):',
    '  - 육아·산모: 새벽 수유등 아래 아기방 탁자 위의 상품, 아빠 손이 상품을 집는 장면, 정돈된 아기방·기저귀 가방 옆. 아기는 손·발도 넣지 않는다 — 아기가 나오면 이미지 모델 안전 필터에 막힌다 (2026-12-14). 아기방 소품(모빌·속싸개·젖병)으로 분위기를 낸다.',
    '  - 식품·밀키트: 조리된 완성 모습이 김 나는 상태로 식탁 가운데, 포장은 옆에. 군침 도는 클로즈업, 따뜻한 조명.',
    '  - 술안주: 밤 거실 낮은 조명, 맥주잔·소주잔 옆에 막 데운 안주, 영화 틀어 둔 TV 불빛.',
    '  - 셰프·맛집: 식당에서 나온 듯한 한 상 차림, 포장과 완성 요리를 나란히.',
    '  - 오늘 특가: 그 상품이 쓰이는 집 안 장면. 할인 스티커·리본 같은 광고 연출은 하지 않는다 (2026-12-18 광고 티 줄이기).',
    '- 사람 얼굴은 넣지 않는다 (손·뒷모습은 괜찮다). 다른 브랜드 로고는 넣지 않는다.',
    '- image_caption 은 이미지 위에 크게 박을 한국어 한 줄 (공백 포함 4~14자). 본문 첫 줄의 핵심이나 상황을 짧게 (예: "새벽 3시 필수템", "아기 재우고 한 잔", "그 집 곱창 그대로"). 가격 숫자·할인율은 넣지 않는다. 장면만으로 충분하면 빈 문자열.',
  ].filter(Boolean).join('\n')
  const out = await withRetry(() => generateStructured(prompt, WRITE_SCHEMA, Written, {
    toolName: 'coupang_post', system, maxTokens: 4096, ...(photos.images.length ? { images: photos.images } : {}),
  }), 3, { patient: true })
  const want = list ? 3 : 1
  const picks = [...new Set(out.picks)].slice(0, want)
  if (picks.length < want) throw new Error(`AI 가 상품을 ${want}개 고르지 않았습니다 (${out.picks.join(', ')}).`)
  const bad = picks.find((p) => p >= candidates.length)
  if (bad !== undefined) throw new Error(`AI 가 없는 후보 번호(${bad})를 골랐습니다.`)
  let text = out.text.trim()
  // 지시만으로는 익숙한 끝맺음·광고 말투(장바구니·로켓배송)로 돌아가거나 길어지기도 한다 —
  // 걸리는 것이 있으면 한 번 고쳐 쓰게 하고, 고친 쪽이 덜 걸릴 때만 받는다
  const problems = coupangTextProblems(text, { list })
  if (problems.length) {
    const fixed = await withRetry(() => generateStructured([
      '아래 Threads 글을 고친다. 내용·상품·말투는 그대로 두고 아래 문제만 고친다.',
      ...problems.map((p) => `- ${p}`),
      '',
      text,
    ].join('\n'), EMOJI_SCHEMA, Emojified, { toolName: 'coupang_emoji', system, maxTokens: 2048 }), 3, { patient: true })
    if (coupangTextProblems(fixed.text, { list }).length < problems.length) text = fixed.text.trim()
  }
  const caption = out.image_caption?.trim() || null
  const chosen = picks.map((p, i) => ({
    ...candidates[p],
    name: out.names[i]?.trim() || candidates[p].product.title.slice(0, 30),
    downside: out.downsides?.[i]?.trim() || null,
  }))
  return { chosen, reason: out.reason.trim(), text, image: { concept: out.image_concept.trim(), caption }, topicTag: chooseTopicTag(out.topic_tag, COUPANG_TAGS[angle]) }
}

/**
 * 상품을 고르고 글을 쓰고 링크를 만든다.
 * keyword 를 주면 그 검색어로만 찾는다 (쿠팡 메뉴의 수동 생성).
 */
export async function pickCoupangProduct(client: CoupangClient, opts: { keyword?: string; angle?: CoupangAngle; postAt?: Date; subId?: string; format?: CoupangFormat; random?: () => number } = {}): Promise<CoupangPick> {
  const ctx: PickContext = { postAt: opts.postAt ?? new Date() }
  const angle: CoupangAngle = opts.angle ?? pickAngle({ angles: recentAngleRows() })
  const recent = recentPicks()
  // 검색어를 못 정해도 베스트 목록에서 고를 수 있다 — 검색어 한 번 실패로 쿠팡글을 버리지 않는다.
  // 골드박스 특가 방향은 검색하지 않는다 — 오늘 할인 목록 자체가 후보다 (검색은 시간당 호출 수가 정해져 있다)
  const keywords = opts.keyword?.trim() ? [opts.keyword.trim()]
    : angle === 'deal' && client.discover ? []
    : await planKeywords(angle, recent, ctx).catch((error) => {
      if (!client.discover) throw error
      logWarn('coupang', '검색어를 정하지 못해 쿠팡 베스트 목록에서만 고릅니다', { error: error instanceof Error ? error.message : String(error) })
      return [] as string[]
    })

  const seen = new Set<number>()
  const pool: Candidate[] = []
  const searched: string[] = []
  // 검색어를 정해 주지 않았으면 쿠팡 베스트 목록도 후보로 본다 — 많이 팔리는 순위가 그대로 있다
  if (!opts.keyword?.trim() && client.discover) {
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
  // 하루 10개를 올려도 검색 한도(시간당 약 10회)에 걸리지 않게 글 하나에 검색은 세 번까지
  for (const keyword of keywords.slice(0, 3)) {
    const found = await client.search(keyword).catch((error) => {
      logWarn('coupang', `쿠팡 검색 실패 — 다른 검색어·베스트 목록으로 고릅니다: ${keyword}`, { error: error instanceof Error ? error.message : String(error) })
      return null
    })
    searched.push(found ? `${keyword} ${found.length}개` : `${keyword} 실패`)
    if (!found) continue
    for (const product of found) {
      if (seen.has(product.productId) || !eligible(product, recent.ids)) continue
      seen.add(product.productId)
      pool.push({ keyword, product })
    }
    if (pool.length >= PICK_RULES.shortlist * 2) break
  }
  if (!pool.length) throw new Error(`조건에 맞는 상품을 찾지 못했습니다 (검색: ${searched.join(', ')}). ${PICK_RULES.minPrice.toLocaleString('ko-KR')}~${PICK_RULES.maxPrice.toLocaleString('ko-KR')}원, 의류·생활용품 제외, 리뷰가 보이면 ${PICK_RULES.minRatingCount}개·평점 ${PICK_RULES.minRating} 이상만 고릅니다.`)

  // 검색 후보와 베스트 후보를 섞어 둘 다 보이게 한다 — 베스트가 순위 덤으로 자리를 다 차지하지 않게 반씩
  const byScore = (a: Candidate, b: Candidate) => popularity(b.product, b.best) - popularity(a.product, a.best)
  const fromBest = pool.filter((c) => c.best).sort(byScore)
  const fromSearch = pool.filter((c) => !c.best).sort(byScore)
  const half = Math.ceil(PICK_RULES.shortlist / 2)
  const shortlist = [...fromSearch.slice(0, fromBest.length && fromSearch.length ? half : PICK_RULES.shortlist), ...fromBest.slice(0, PICK_RULES.shortlist)]
    .slice(0, PICK_RULES.shortlist)
  const hook = pickHook(recent.hooks)
  // 리스트형은 후보가 셋 넘게 있어야 한다. 직접 검색어를 준 글(쿠팡 메뉴)은 상품 하나
  const format: CoupangFormat = shortlist.length < 4 || opts.keyword?.trim() ? 'single' : opts.format ?? pickFormat(recentFormatRows())
  // 후보 사진을 같이 보여 준다 — 후킹 이미지가 상품 사진에서 나오니 사진이 좋은 상품을 고르게
  const photos = await candidatePhotos(shortlist).catch(() => ({ images: [], index: [] }))
  const written = await chooseAndWrite(shortlist, angle, ctx, hook, recent, photos, format, (opts.random ?? Math.random)() < LINK_HINT_SHARE)
  const tag = opts.subId ? { subId: opts.subId } : undefined
  const items: ListItem[] = []
  for (const c of written.chosen) items.push({ keyword: c.keyword, product: c.product, url: await client.issue(c.product, tag), name: c.name, downside: c.downside })
  const [first] = items
  // 수수료는 누른 뒤 24시간 안에 산 물건 전부에서 나온다 — 누를 거리를 하나 더 (2026-12-03). 못 만들어도 쿠팡글은 쓴다
  const extraUrl = client.issuePage ? await client.issuePage(GOLDBOX_PAGE, tag).catch((error) => {
    logWarn('coupang', '오늘 특가 모음 링크를 만들지 못해 상품 링크만 답니다', { error: error instanceof Error ? error.message : String(error) })
    return undefined
  }) : undefined
  return { keyword: first.keyword, product: first.product, url: first.url, reason: written.reason, angle, hook, text: written.text, image: written.image,
    note: { name: first.name, downside: first.downside }, topicTag: written.topicTag,
    ...(format === 'list' ? { items } : {}),
    ...(opts.subId ? { subId: opts.subId } : {}), ...(extraUrl ? { extraUrl } : {}) }
}
