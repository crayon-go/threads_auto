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
  animal: '동물',
  landscape: '풍경',
  food: '음식',
  fitness: '운동',
  cooking: '요리',
  travel_kr: '국내여행',
  travel_abroad: '해외여행',
  hobby: '취미',
  fashion: '패션',
  etc: '기타',
} as const

export type CategoryKey = keyof typeof CATEGORIES

export const CATEGORY_KEYS = Object.keys(CATEGORIES) as CategoryKey[]

export function isCategoryKey(v: unknown): v is CategoryKey {
  return typeof v === 'string' && v in CATEGORIES
}

/** DB 에 저장된 키를 화면용 한글 라벨로. 모르는 값이면 null (배지를 달지 않는다). */
export function categoryLabel(key: string | null): string | null {
  return isCategoryKey(key) ? CATEGORIES[key] : null
}
