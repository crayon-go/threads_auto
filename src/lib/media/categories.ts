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
  // 먹고 마시는 것 — 식사·디저트·술은 2026-11-14 에 하위로 나눴다 (식사 397장 안에서 육회·파스타·라멘이 한 글에 섞였다)
  food_korean: '한식·고기',
  food_japanese: '일식·해산물',
  food_western: '양식·브런치',
  food_etc: '아시아·기타',
  cafe: '카페',
  bakery: '빵·베이커리',
  cake: '케이크',
  dessert_etc: '아이스크림·기타',
  wine: '와인',
  beer_cocktail: '맥주·칵테일',
  soft_drink: '음료',
  cooking: '요리',
  // 바깥 풍경 — '풍경' 하나로는 너무 넓어 쪼갰다 (사진 1,900장을 훑어 자주 나오는 것으로 나눴다)
  sky: '하늘·노을',
  night: '밤·야경',
  sea: '바다·강',
  nature: '자연·숲',
  flower: '꽃',
  city: '도시·거리',
  hotel_room: '객실',
  hotel_pool: '수영장·리조트',
  hotel_view: '창밖 뷰',
  travel_kr: '국내여행',
  travel_abroad: '해외여행',
  inflight: '기내·창밖',
  airport: '공항·비행기',
  // 일상과 취향
  dog: '강아지',
  cat: '고양이',
  animal_etc: '그 외 동물',
  fitness: '운동',
  home: '집·인테리어',
  study: '공부·작업',
  book: '책',
  exhibition: '전시·미술관',
  show: '공연·영화',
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
  return typeof v === 'string' && Object.hasOwn(CATEGORIES, v)
}

/**
 * 화면의 2단 구조 — 상위 칩을 누르면 하위 칩이 펼쳐진다. 하위가 하나뿐인 것은 상위가 곧 그 카테고리다.
 *
 * 하위로 나눈 상위의 키는 **나누기 전 카테고리 키와 같다** (food·animal…). 다시 분류하기 전에 남아 있는
 * 예전 키의 사진이 상위 칸에 그대로 보이고, 다시 분류하면 하위로 들어간다.
 */
export const CATEGORY_GROUPS: { key: string; label: string; children: CategoryKey[] }[] = [
  { key: 'food', label: '식사', children: ['food_korean', 'food_japanese', 'food_western', 'food_etc'] },
  { key: 'cafe', label: '카페', children: ['cafe'] },
  { key: 'dessert', label: '디저트·빵', children: ['bakery', 'cake', 'dessert_etc'] },
  { key: 'drink', label: '술·음료', children: ['wine', 'beer_cocktail', 'soft_drink'] },
  { key: 'cooking', label: '요리', children: ['cooking'] },
  { key: 'sky', label: '하늘·노을', children: ['sky'] },
  { key: 'night', label: '밤·야경', children: ['night'] },
  { key: 'sea', label: '바다·강', children: ['sea'] },
  { key: 'nature', label: '자연·숲', children: ['nature'] },
  { key: 'flower', label: '꽃', children: ['flower'] },
  { key: 'city', label: '도시·거리', children: ['city'] },
  { key: 'hotel', label: '숙소·리조트', children: ['hotel_room', 'hotel_pool', 'hotel_view'] },
  { key: 'travel_kr', label: '국내여행', children: ['travel_kr'] },
  { key: 'travel_abroad', label: '해외여행', children: ['travel_abroad'] },
  { key: 'transport', label: '비행기·교통', children: ['inflight', 'airport'] },
  { key: 'animal', label: '동물', children: ['dog', 'cat', 'animal_etc'] },
  { key: 'fitness', label: '운동', children: ['fitness'] },
  { key: 'home', label: '집·인테리어', children: ['home'] },
  { key: 'study', label: '공부·작업', children: ['study'] },
  { key: 'book', label: '책', children: ['book'] },
  { key: 'culture', label: '전시·공연', children: ['exhibition', 'show'] },
  { key: 'celebration', label: '기념일·선물', children: ['celebration'] },
  { key: 'hobby', label: '취미', children: ['hobby'] },
  { key: 'fashion', label: '패션', children: ['fashion'] },
  { key: 'beauty', label: '뷰티', children: ['beauty'] },
  { key: 'shopping', label: '쇼핑·물건', children: ['shopping'] },
  { key: 'capture', label: '캡처·메모', children: ['capture'] },
  { key: 'etc', label: '기타', children: ['etc'] },
]

/** 나누기 전 키 — 다시 분류해야 하는 사진. 상위 그룹의 키와 같다 */
export const LEGACY_CATEGORY_KEYS = CATEGORY_GROUPS.filter((g) => g.children.length > 1).map((g) => g.key)

/** 이 카테고리 키(하위 또는 예전 키)가 속한 상위 그룹 */
export function categoryGroupOf(key: string | null): { key: string; label: string; children: string[] } | null {
  if (!key) return null
  return [...CATEGORY_GROUPS, ...PERSON_GROUPS].find((g) => g.key === key || (g.children as string[]).includes(key)) ?? null
}

/**
 * 찍은 곳 (2026-11-14 사용자). 카테고리와 따로 매긴다 — "시드니 숙소·음식·거리" 를 한 글로 묶는 데 쓴다.
 * 간판 글자·명소·화폐처럼 사진에 보이는 근거가 있을 때만 정하고, 집 안·음식 클로즈업처럼 알 수 없으면 unknown.
 */
export const REGIONS = {
  kr: '국내',
  japan: '일본',
  china: '중화권',
  sea_asia: '동남아',
  asia_etc: '그 외 아시아',
  europe: '유럽',
  americas: '미주',
  oceania: '호주·대양주',
  mideast_africa: '중동·아프리카',
  unknown: '모름',
} as const

export type RegionKey = keyof typeof REGIONS
export const REGION_KEYS = Object.keys(REGIONS) as RegionKey[]

export function isRegionKey(v: unknown): v is RegionKey {
  return typeof v === 'string' && Object.hasOwn(REGIONS, v)
}

/** 인물 사진에 사람이 몇 명 나오는지 (2026-11-18 사용자). NULL 은 아직 안 매김 */
export const PEOPLE_COUNTS = { one: '1명', multi: '2명 이상', faceless: '얼굴 없음' } as const
export type PeopleKey = keyof typeof PEOPLE_COUNTS
export const PEOPLE_KEYS = Object.keys(PEOPLE_COUNTS) as PeopleKey[]
export function isPeopleKey(v: unknown): v is PeopleKey {
  return typeof v === 'string' && Object.hasOwn(PEOPLE_COUNTS, v)
}

/**
 * 인물 사진의 글자 (2026-11-18 사용자). NULL 은 아직 안 매김.
 * - overlay: 사람이 사진 위에 넣은 글자 — 스토리 문구·캡션·날짜 도장·텍스트 스티커·손글씨 낙서. 원래 주인이 쓴 말이라
 *   그대로 올리면 남의 사진인 게 드러난다. 둘 다 있으면 overlay 가 먼저다
 * - scene: 원래 찍힌 글자 — 간판·스티커·안내문·로고·화면 (명찰·사원증은 세지 않는다). 변형 때 뭉개져 격리되기 쉽다
 */
export const TEXT_MARKS = { overlay: '넣은 글자', scene: '사진 속 글자', no: '글자 없음' } as const
export type TextMarkKey = keyof typeof TEXT_MARKS
export function isTextMarkKey(v: unknown): v is TextMarkKey {
  return typeof v === 'string' && Object.hasOwn(TEXT_MARKS, v)
}

/** 화면용 지역 라벨. 모름·미분류는 null (배지를 달지 않는다) */
export function regionLabel(key: string | null): string | null {
  return isRegionKey(key) && key !== 'unknown' ? REGIONS[key] : null
}

/**
 * 인물 사진의 카테고리. 사람이 등록할 때 정한다 — AI 판정 목록(CATEGORY_KEYS)에 넣으면
 * 인물 없는 사진에도 이 키가 매겨지므로 따로 둔다.
 */
export const PERSON_CATEGORIES = {
  // 거의 모든 인물 사진이 승무복이라(604장 중 583장) '스튜어디스' 한 칸은 나누는 기준이 못 됐다 —
  // 어디서 무엇을 하는 사진인지로 나눈다 (2026-11-15 사용자)
  crew_cabin: '기내 근무',
  crew_lavatory: '기내 화장실 셀카',
  crew_airport: '공항·출근길',
  crew_group: '동료와 함께',
  layover_hotel: '호텔',
  uniform_mirror: '거울 셀카',
  uniform_portrait: '상반신·얼굴',
  casual_selfie: '사복 셀카',
  person_etc: '기념일·기타',
} as const

export type PersonCategoryKey = keyof typeof PERSON_CATEGORIES

export function isPersonCategoryKey(v: unknown): v is PersonCategoryKey {
  return typeof v === 'string' && Object.hasOwn(PERSON_CATEGORIES, v)
}

export const PERSON_CATEGORY_KEYS = Object.keys(PERSON_CATEGORIES) as PersonCategoryKey[]

/** 인물 화면의 2단 구조. 상위 키는 하위 키와 겹치지 않는다 (하위가 하나뿐인 기타는 상위가 곧 하위) */
export const PERSON_GROUPS: { key: string; label: string; children: PersonCategoryKey[] }[] = [
  { key: 'work', label: '근무 중', children: ['crew_cabin', 'crew_lavatory', 'crew_airport', 'crew_group'] },
  { key: 'layover', label: '레이오버', children: ['layover_hotel'] },
  { key: 'uniform', label: '유니폼 셀카', children: ['uniform_mirror', 'uniform_portrait'] },
  { key: 'casual', label: '사복', children: ['casual_selfie'] },
  { key: 'person_etc', label: '기타', children: ['person_etc'] },
]

/** 이 사진의 카테고리를 다시 매겨야 하나 — 비었거나, 나누기 전 키이거나, 인물·인물 없음 키가 바뀌어 붙은 것 */
export function needsCategory(subject: string | null, key: string | null): boolean {
  if (!key) return true
  if (subject === 'person') return !isPersonCategoryKey(key)
  return !isCategoryKey(key)
}

/**
 * DB 에 저장된 키를 화면용 한글 라벨로. 모르는 값이면 null (배지를 달지 않는다).
 * 인물 사진은 검사가 인물 없는 사진용 키를 채워 둘 수 있어 인물 카테고리만 인정한다.
 */
export function categoryLabel(key: string | null, subject?: string | null): string | null {
  if (subject === 'person') return isPersonCategoryKey(key) ? PERSON_CATEGORIES[key] : null
  if (isCategoryKey(key)) return CATEGORIES[key]
  // 다시 분류하기 전의 예전 키 — 상위 이름으로 보인다
  return key && LEGACY_CATEGORY_KEYS.includes(key) ? categoryGroupOf(key)!.label : null
}
