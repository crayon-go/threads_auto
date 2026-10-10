/**
 * 인물 없는 사진의 세부 카테고리.
 *
 * DB(media_assets.category)에는 키를 저장하고, 화면에서 한글 라벨로 바꾼다.
 * 판정은 media-screener 가 사진 검사와 같은 비전 호출에서 함께 받아 온다 —
 * 카테고리만을 위해 호출을 한 번 더 내지 않기 위해서다.
 *
 * '음식'과 '요리'를 나누는 기준: 요리는 **만드는 과정**(주방·조리 도구·재료 손질)이고,
 * 음식은 완성된 것을 먹는 장면(식당·카페·상차림)이다.
 */
export const CATEGORIES = {
  // 먹고 마시는 것
  food: '식사',
  cafe: '카페',
  dessert: '디저트·빵',
  drink: '술·음료',
  cooking: '요리',
  // 바깥 풍경 — '풍경' 하나로는 너무 넓어 쪼갰다 (사진 1,900장을 훑어 자주 나오는 것으로 나눴다)
  sky: '하늘·노을',
  night: '밤·야경',
  sea: '바다·강',
  nature: '자연·숲',
  flower: '꽃',
  city: '도시·거리',
  hotel: '숙소·리조트',
  travel_kr: '국내여행',
  travel_abroad: '해외여행',
  transport: '비행기·교통',
  // 일상과 취향
  animal: '동물',
  fitness: '운동',
  home: '집·인테리어',
  study: '공부·작업',
  book: '책',
  culture: '전시·공연',
  celebration: '기념일·선물',
  hobby: '취미',
  fashion: '패션',
  beauty: '뷰티',
  shopping: '쇼핑·물건',
  capture: '캡처·메모',
  etc: '기타',
} as const

export type CategoryKey = keyof typeof CATEGORIES

export const CATEGORY_KEYS = Object.keys(CATEGORIES) as CategoryKey[]

export function isCategoryKey(v: unknown): v is CategoryKey {
  return typeof v === 'string' && v in CATEGORIES
}

/**
 * 인물 사진의 카테고리. 사람이 등록할 때 정한다 — AI 판정 목록(CATEGORY_KEYS)에 넣으면
 * 인물 없는 사진에도 이 키가 매겨지므로 따로 둔다.
 */
export const PERSON_CATEGORIES = {
  stewardess: '스튜어디스',
  selfie: '셀카',
} as const

export type PersonCategoryKey = keyof typeof PERSON_CATEGORIES

export function isPersonCategoryKey(v: unknown): v is PersonCategoryKey {
  return typeof v === 'string' && Object.hasOwn(PERSON_CATEGORIES, v)
}

/**
 * DB 에 저장된 키를 화면용 한글 라벨로. 모르는 값이면 null (배지를 달지 않는다).
 * 인물 사진은 검사가 인물 없는 사진용 키를 채워 둘 수 있어 인물 카테고리만 인정한다.
 */
export function categoryLabel(key: string | null, subject?: string | null): string | null {
  if (subject === 'person') return isPersonCategoryKey(key) ? PERSON_CATEGORIES[key] : null
  return isCategoryKey(key) ? CATEGORIES[key] : null
}
