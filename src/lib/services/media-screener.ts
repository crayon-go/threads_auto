/**
 * 게시 전 사진 검사.
 *
 * 왜 필요한가 (실제로 겪은 일)
 *   페르소나는 대한항공 퇴사 승무원인데, inbox 에 섞여 있던 사진에는 **다른 항공사 유니폼**과
 *   금색 이름표(부분적으로 읽히는 실명)가 찍혀 있었다. 종횡비·용량 검사(image-prep)는
 *   이걸 잡지 못하고, 그 사진이 승인 큐까지 올라왔다. 규격은 "올릴 수 있는가" 만 보고
 *   "올려도 되는가" 는 아무도 보지 않았던 것이다.
 *
 * 배정 앞에서 DB 검사 상태를 확인한다. 파일은 옮기지 않는다.
 *
 * 검사가 불가능할 때(키 없음·설정 off)는 `skipped` 로 두고 게시 풀에 넣는다.
 * 검사 때문에 게시가 멈추는 쪽이 더 나쁘기 때문이다 — 막고 싶으면 설정을 켜 두면 된다.
 */
import { personConfirmedSql } from './person-confirm'
import sharp from 'sharp'
import { z } from 'zod'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { shortScreenReason } from '@/lib/media/screen-reason'
import { generateStructured, isClaudeConfigured, withRetry, type ImageInput } from '@/lib/clients/claude'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { getDb } from '@/lib/db'
import { clearResume, loadResume, saveResume } from '@/lib/services/resume-state'
import { CATEGORY_KEYS, PERSON_CATEGORY_KEYS, REGION_KEYS, isCategoryKey, isPersonCategoryKey, isPeopleKey, isRegionKey, isTextMarkKey, needsCategory, type CategoryKey, type PeopleKey, type PersonCategoryKey, type RegionKey, type TextMarkKey } from '@/lib/media/categories'
import { fileDigest } from '@/lib/media/file-hash'
import { assetLifecycleError, invalidateAssetPosts, recheck } from '@/lib/services/media-manager'
// personaPrompt 는 쓰지 않는다 — 관심사·말투·추가 지침까지 다 붙어서, 모델이 글쓰기 규칙
// ("먼저 브랜드/제품명 언급 금지") 을 사진 판정 기준으로 읽고 로고 있는 사진을 전부 막았다
import { getPersona } from '@/lib/services/persona'
import { getSettings } from '@/lib/settings'
import { SQL_NOW } from '@/lib/time'
import type { MediaAssetRow } from './media-manager'

export type ScreenState = 'pending' | 'passed' | 'blocked' | 'skipped'

/** 게시에 배정될 수 있는 검사 상태. SQL 에 그대로 박지 않고 여기서 한 번만 정한다. */
export const USABLE_SCREEN_STATES = ['passed', 'skipped'] as const
export { shortScreenReason }
export const USABLE_SCREEN_SQL = `screen_state IN ('passed','skipped')`

/**
 * 걸린 항목 키.
 *
 * 처음에는 브랜드 로고·차량 번호판·술·화질까지 넣었다가 걷어냈다. 201장 중 72장이 걸렸고
 * 그중 대부분(워커힐 로고, 샤넬 장식, 캘리포니아 번호판, 와인)은 **페르소나와 아무 상관이 없는,
 * 여행 다니면 그냥 찍히는 것들**이었다. 검사는 페르소나와 모순되는 것만 잡는다.
 */
export const SCREEN_FLAGS = {
  uniform: '대한항공이 아닌 항공사 승무복·식별 요소',
  name: '본인이 아닌 이름이 읽힘',
  /** 2026-11-09 검토: 변형본의 깨진 글자·비현실적인 꽃에 'AI 사진' 댓글이 줄줄이 달리고 글을 지웠다 */
  ai_look: 'AI 생성·합성 티가 남',
  /** 모델이 아니라 코드가 붙인다 (파일을 열 수 없는 경우) */
  unreadable: '파일을 읽을 수 없음',
} as const

export type ScreenFlag = keyof typeof SCREEN_FLAGS

/** 모델이 고를 수 있는 항목 — unreadable 은 코드 전용이라 제외한다. */
const MODEL_FLAGS: ScreenFlag[] = ['uniform', 'name', 'ai_look']

/** DB 에 넣어 둔 flags JSON 을 화면용 한글 라벨로 바꾼다. 모르는 키는 버린다. */
export function screenFlagLabels(json: string | null): string[] {
  if (!json) return []
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((f): f is ScreenFlag => typeof f === 'string' && f in SCREEN_FLAGS)
      .map((f) => SCREEN_FLAGS[f])
  } catch {
    return []
  }
}

export type ScreenOutcome = {
  assetId: number
  filename: string
  state: Exclude<ScreenState, 'pending'>
  reason: string | null
  flags: string[]
}

const Verdict = z.object({
  verdict: z.enum(['pass', 'block']),
  flags: z.array(z.string()).max(8).default([]),
  reason: z.string().max(300).default(''),
  category: z.string().default('etc'),
  region: z.string().default('unknown'),
  people: z.string().optional(),
  has_text: z.string().optional(),
  text_only: z.boolean().default(false),
})

/** 카테고리·지역 판정 지침. 검사 프롬프트와 분류 단독 프롬프트가 같은 기준을 쓴다. */
const CATEGORY_GUIDE = [
  '사진의 주제에 가장 가까운 카테고리 키를 하나 고른다:',
  '- 식사(끼니 음식·식당 상차림): food_korean(한식·고기 — 찌개·국밥·비빔밥·반찬·육회·삼겹살·고기구이·분식) /',
  '  food_japanese(일식·해산물 — 초밥·사시미·라멘·우동·돈카츠·오마카세, 굴·성게·새우·문어 같은 해산물 요리) /',
  '  food_western(양식·브런치 — 파스타·스테이크·피자·버거·샐러드·샌드위치·브런치·파인다이닝 코스) /',
  '  food_etc(아시아·기타 — 중식·동남아·인도·멕시코 음식, 편의점·도시락처럼 위 셋에 안 맞는 끼니)',
  '- cafe(카페 — 카페 공간이나 커피·라떼가 주제)',
  '- 디저트: bakery(빵·베이커리 — 크루아상·소금빵·베이글·도넛·쿠키·빵집 진열) / cake(케이크 — 조각·홀 케이크) /',
  '  dessert_etc(아이스크림·기타 — 아이스크림·빙수·아사이볼·떡·화과자·티라미수·과일 디저트)',
  '- 술·음료: wine(와인) / beer_cocktail(맥주·칵테일 — 맥주·칵테일·위스키·하이볼·소주·막걸리) / soft_drink(음료 — 주스·에이드·차·병 음료처럼 술이 아닌 것)',
  '- cooking(요리 — 만드는 과정: 주방·조리·재료 손질)',
  '- sky(하늘·노을 — 낮 하늘·구름·노을이 주인공) / night(밤·야경 — 밤하늘·달·야경) / sea(바다·강 — 바다·강·호수·해변)',
  '- nature(자연·숲 — 산·숲·나무·공원·잔디) / flower(꽃 — 꽃·꽃다발·꽃나무) / city(도시·거리 — 거리·건물·골목)',
  '- 숙소: hotel_room(객실 — 침대·욕실·객실 내부) / hotel_pool(수영장·리조트 — 수영장·리조트 시설·해변 선베드) / hotel_view(창밖 뷰 — 숙소 창·발코니 너머 풍경)',
  '- travel_kr(국내 여행지 — 한글 간판·한국 관광지) / travel_abroad(해외 여행지 — 외국 거리·명소·랜드마크)',
  '- 비행기: inflight(기내·창밖 — 기내 좌석·기내식·비행기 창밖 구름·날개) / airport(공항·비행기 — 공항·라운지·게이트·비행기 외관, 기차·버스 같은 다른 교통도)',
  '  여행지에서 찍었어도 하늘·바다·음식·숙소가 주인공이면 그 카테고리를 고른다. 여행지라는 것 자체가 주제일 때만 여행을 고른다.',
  '- 동물: dog(강아지) / cat(고양이) / animal_etc(그 외 동물 — 새·청설모·물고기·동물원 동물 등)',
  '- fitness(운동 — 헬스·러닝·요가·등산 등)',
  '- home(집·인테리어 — 방·침대·소품·창가) / study(공부·작업 — 노트북·필기·책상 작업) / book(책 — 책·독서가 주제)',
  '- exhibition(전시·미술관 — 전시회·미술관·박물관·팝업) / show(공연·영화 — 공연·콘서트·뮤지컬·영화관)',
  '- celebration(기념일·선물 — 생일 케이크·초·크리스마스 장식·선물·편지)',
  '- hobby(취미 — 악기·게임·공예·사진 찍기 등)',
  '- fashion(패션 — 옷·신발·가방·코디) / beauty(뷰티 — 화장품·네일·향수) / shopping(쇼핑·물건 — 산 물건·포장·매장)',
  '- capture(캡처·메모 — 휴대폰 화면 캡처·TV 화면·메모·영수증·글귀가 주인공)',
  '- etc(어디에도 맞지 않을 때)',
  '여러 카테고리에 걸치면 사진에서 가장 크게 찍힌 주제를 따른다. 확신이 없으면 etc.',
  '',
  '**인물 사진**(요청에 "인물 사진이다" 라고 적혀 있을 때)은 위 키 대신 아래 인물용 키에서 고른다 — 어디서 무엇을 하는 사진인가:',
  '- crew_cabin(기내 근무 — 갤리·통로·좌석·카트, 기내에서 일하거나 쉬는 모습) / crew_lavatory(기내 화장실 셀카 — 기내 화장실 거울)',
  '- crew_airport(공항·출근길 — 공항·라운지·게이트·에스컬레이터·캐리어 끌기·브리핑룸·크루 버스·비행기 앞)',
  '- crew_group(동료와 함께 — 두 사람 이상이 함께 찍힌 사진. 장소보다 이것이 먼저다)',
  '- layover_hotel(호텔 — 호텔 방·욕실 거울·로비·숙소 창가)',
  '- uniform_mirror(거울 셀카 — 승무복 차림이고 장소를 알 수 없는 거울 셀카) / uniform_portrait(상반신·얼굴 — 배경이 거의 없는 승무복 상반신·얼굴)',
  '- casual_selfie(사복 셀카 — 승무복이 아닌 평상복 차림, 여행지·일상) / person_etc(기념일·기타 — 크리스마스트리·생일 등 위에 안 맞는 것)',
  '',
  '찍은 곳(region)도 하나 고른다: kr(국내) / japan(일본) / china(중국·홍콩·대만·마카오) / sea_asia(동남아) / asia_etc(그 외 아시아) /',
  '  europe(유럽) / americas(미국·캐나다·중남미) / oceania(호주·뉴질랜드·괌·사이판) / mideast_africa(중동·아프리카) / unknown(알 수 없음)',
  '  간판·메뉴·표지판의 글자와 언어, 알려진 명소, 화폐, 차량·도로처럼 사진에 보이는 근거가 있을 때만 정한다.',
  '  집 안·음식 클로즈업·동물처럼 어디인지 근거가 없으면 unknown. 짐작해서 kr 로 채우지 않는다.',
  '',
  '인물 사진이면 나오는 사람 수(people)도 매긴다: one(1명) / multi(2명 이상) / faceless(얼굴 없음).',
  '  사진의 주인공으로 함께 찍힌 사람을 센다. 거울에 비친 본인은 한 명으로 세고, 멀리 작게 지나가는 행인은 세지 않는다.',
  '  얼굴이 사진에 아예 없고 다리·몸·팔·손만 나오면 faceless. 뒷모습이거나 폰·마스크로 얼굴을 가린 셀카는 얼굴이 있는 사진이라 one/multi 로 센다.',
  '인물 사진이면 글자(has_text)도 매긴다: overlay / scene / no.',
  '  overlay — 사람이 사진 위에 넣은 글자: 인스타 스토리 문구, 캡션, 날짜 도장, 텍스트 스티커, 이모지 문구, 손글씨 낙서. 사진 속 사물에 붙은 게 아니라 화면 위에 떠 있다. 하나라도 있으면 overlay.',
  '  scene — overlay 는 없고, 원래 찍힌 글자가 또렷하게 보일 때: 간판, 스티커, 안내문, 표지판, 로고, 휴대폰·모니터 화면, 옷·가방의 글자, 종이.',
  '    명찰·사원증의 글자는 세지 않는다. 너무 작고 흐려 글자인지 알 수 없는 것도 세지 않는다.',
  '  no — 둘 다 없을 때.',
].join('\n')

const VERDICT_SCHEMA = {
  type: 'object' as const,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'block'], description: '게시해도 되면 pass, 아니면 block' },
    flags: {
      type: 'array',
      items: { type: 'string', enum: MODEL_FLAGS },
      description: '걸린 항목 키. pass 면 빈 배열',
    },
    reason: { type: 'string', description: 'block 이면 문제가 된 곳과 무엇이 문제인지만 짧게 (한국어). 사진 내용·옷차림·배경 설명은 쓰지 않는다. pass 면 빈 문자열' },
    category: { type: 'string', enum: [...CATEGORY_KEYS, ...PERSON_CATEGORY_KEYS], description: '사진 주제 카테고리 키 (인물 사진이면 인물용 키)' },
    region: { type: 'string', enum: REGION_KEYS, description: '찍은 곳 키. 근거가 없으면 unknown' },
    people: { type: 'string', enum: ['one', 'multi', 'faceless'], description: '인물 사진에 나오는 사람 수 — 1명이면 one, 2명 이상이면 multi, 얼굴이 아예 없고 다리·몸·팔만 나오면 faceless. 인물 없는 사진이면 생략' },
    has_text: { type: 'string', enum: ['overlay', 'scene', 'no'], description: '인물 사진의 글자 — 사람이 사진 위에 넣은 문구·캡션·날짜·텍스트 스티커·낙서가 있으면 overlay, 그것은 없고 원래 찍힌 간판·스티커·로고·화면 글자(명찰·사원증 제외)가 또렷하면 scene, 둘 다 없으면 no. 인물 없는 사진이면 생략' },
    text_only: { type: 'boolean', description: 'ai_look 사유가 글자(명찰·스티커·로고·간판·안내문)가 뭉개지거나 바뀐 것뿐이면 true. 그 밖의 흔적이 있거나 ai_look 이 아니면 false' },
  },
  required: ['verdict', 'flags', 'reason', 'category', 'region'],
}

/**
 * 사진 1장을 비전 입력으로 줄인다.
 *
 * 글쓰기용(768px)보다 크게 보낸다. 768px 로 처음 돌렸을 때, 어두운 옷장 배경에 걸려 있던
 * **다른 항공사 승무복(윙 배지·스카프·앞치마)과 금색 명찰을 "코트와 넥타이" 로 읽고 통과**시켰다.
 * 걸러야 하는 것들(로고·명찰·번호판·워터마크)은 대부분 사진의 작은 영역에 있어서,
 * 해상도를 아끼면 검사 자체가 무의미해진다.
 */
async function toVisionInput(filePath: string, width = 1400): Promise<ImageInput | null> {
  try {
    const buf = await sharp(filePath)
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality: 88 })
      .toBuffer()
    return { base64: buf.toString('base64'), mediaType: 'image/jpeg' }
  } catch (e) {
    logWarn('media', '검사용 이미지 변환 실패', { filePath, error: e })
    return null
  }
}

/**
 * 검사 지침 — 매번 같은 부분. system 에 두고 캐시한다 (2026-11-14: 장당 입력의 약 70% 가 이 지침이었다).
 * 호출마다 다른 것(사진 장수·인물 원본 여부)은 여기 넣지 말고 screenRequest 에 둔다 — 한 글자라도 바뀌면 캐시가 깨진다.
 */
function screenSystem(extraRules: string): string {
  const persona = getPersona()
  return [
    `이 사진이 "${persona.name}" 본인이 찍은 사진으로 통할 수 있는지만 본다.`,
    '사진은 한 장 또는 두 장이 온다. 두 장이면 첫째는 원본, **둘째가 실제로 올라갈 사진**(원본을 AI 로 조금 바꾼 변형본)이고 판정은 둘째 기준이다.',
    '검사 범위는 **딱 세 가지**다. 그 외에는 무엇이 찍혀 있든 pass 다.',
    '',
    '## 화자 (판정에 필요한 것만)',
    `이름: ${persona.name}`,
    persona.job ? `이력: ${persona.job}` : null,
    '이 두 줄 밖의 것은 판정 근거가 아니다.',
    '',
    '## block 할 것 — 이 셋뿐이다',
    '1. **대한항공이 아닌 항공사의 승무원 유니폼·식별 요소** (flag: uniform)',
    '   화자는 대한항공 승무원이었다. 다른 항공사 승무복이 찍혀 있으면 이력과 모순된다.',
    '   승무복은 재킷·스카프·앞치마·윙 배지가 세트다 — 옷걸이에 걸려 있거나 배경에 있어도 block.',
    '   대한항공(하늘색 유니폼, 태극 마크) 이거나 어느 항공사인지 분간이 안 되면 block 하지 않는다.',
    `2. **"${persona.name}" 이 아닌 사람을 특정하는 이름이 읽히는 것** (flag: name)`,
    '   명찰·사원증·신분증·이름이 적힌 수하물 택, 받는 사람/보내는 사람이 적힌 카드처럼',
    '   **실제 사람을 가리키는 이름**이 또렷하게 읽힐 때만이다.',
    `   글자가 실제로 읽혀야 하고, "${persona.name}" 본인 이름이면 pass. 모자이크로 가려 읽히지 않는 이름도 pass.`,
    '   **영문 단어를 계정 아이디로 추측하지 마라.** 가게 상호, 브랜드, 제품명, 케이크·컵에 적힌',
    '   장식 문구는 사람 이름이 아니다. 실제로 사람 이름인지 확실하지 않으면 pass 다.',
    '3. **AI 로 만들거나 합성한 티가 나는 것** (flag: ai_look) — 두 장이면 둘째 사진에서 본다',
    '   보는 사람이 "AI 사진이네" 하고 알아챌 만한 흔적이 **하나라도 또렷하면** block. 실제로 겪은 일: 꽃 사진에',
    '   "AI티 너무 나", "AI 사진 아냐?" 댓글이 8개 달려 글을 지웠고, 기내 사진에는 "사진에 글자 다 깨져있고" 가 달렸다.',
    '   - 뭉개지거나 뜻 없는 글자: 간판·라벨·표지판·화면·종이의 글자가 녹거나 이상한 기호가 됨',
    '   - 손·손가락·팔 모양이 이상함, 물건이 몸이나 다른 물건과 녹아 붙음, 경계가 어색하게 번짐',
    '   - 꽃잎·나뭇잎·음식이 비현실적으로 매끈하거나 같은 모양이 반복됨, 존재하기 어려운 색·형태',
    '   - 피부가 플라스틱처럼 매끈함, 조명·그림자 방향이 서로 맞지 않음',
    // 2026-11-17 점검: 아래 셋은 기존 기준으로 모두 통과했지만 댓글에서 AI 라고 지적받았다.
    '   - **원본과 비교해 중심 사물이 바뀜**: 꽃의 종류·색이 달라짐(노란 라넌큘러스 → 분홍·흰 혼합 꽃다발), 음식 모양이 균일한 면발처럼 바뀜, 그릇·소품이 고급스럽게 바뀜',
    '   - **원본보다 광고·스톡 사진에 가까워짐**: 원본에 없던 얕은 심도(배경 흐림), 역광·노을빛, 따뜻한 색보정, 깔끔하게 정돈된 소품. 휴대폰으로 대충 찍은 원본이 화보처럼 됐으면 block',
    '   - **읽히던 글자가 바뀜**: 로고·항공사 이름·명찰 글자가 원본과 다르게 바뀌었으면 한 글자라도 block (실제 사례: KOREAN AIR → KHAAN AIR)',
    // 2026-11-17: 얼굴 변환을 넣자 "얼굴 생김새가 다른 사람처럼 바뀌었다" 로 막았다 — 그게 의도다.
    `   - 인물: **인물 사진은 주인공 얼굴을 일부러 "${persona.name}" 의 얼굴로 바꾼다.** 얼굴 생김새·화장·머리 정돈이 원본과 다른 것은 사유가 아니다. ` +
      '얼굴 자체의 흔적만 본다 — 좌우 완벽 대칭, 플라스틱처럼 매끈한 피부, 치아·눈동자·귀걸이 좌우가 어색함, 머리카락이 배경이나 옷과 녹아 붙음, 스카프·옷 무늬가 뭉개짐',
    '   두 장이면 **반드시 첫째와 둘째를 나란히 비교한다** — 원본에 원래 있던 흐린 배경, 필터·보정, 예쁜 사진인 것 자체는 사유가 아니고, 변형에서 새로 생긴 것만 본다. 흔적이 확실할 때만 block 한다.',
    '   요청에 "3번은 보지 않는다" 고 적혀 있으면 3번은 건너뛰고 ai_look 을 쓰지 않는다.',
    '',
    '## 어디를 보나',
    '주제만 보지 말고 배경도 훑어라. 실제로 놓친 사례: 책상 위 기념품이 주제인 사진이었지만',
    '뒤쪽 옷걸이에 다른 항공사 승무복(윙 배지·줄무늬 스카프·붉은 앞치마)과 이름이 적힌 금색',
    '명찰이 걸려 있었다. 옷걸이·벽·거울을 특히 본다.',
    '',
    '## block 하지 말 것 (실제로 잘못 막았던 것들이다)',
    '- **브랜드·로고·상표.** 호텔 로고, 샤넬·명품 제품, 카페 컵, 간판 전부 pass 다.',
    '  여행하고 소비하면 브랜드는 당연히 찍힌다. 항공사 유니폼만 예외다.',
    '- **가게 상호·꽃집 이름·상품명.** 노출돼도 상관없다.',
    '- **차량 번호판, 외국 거리, 영수증 같은 것.** 여행 사진에 흔히 들어간다. pass.',
    '- **술·담배·음식.** 와인이 주제여도 pass.',
    '- **얼굴.** 본인이든 옆 사람이든 얼굴은 block 사유가 아니다.',
    '- 흐림·잘림 같은 화질. 사진 고르기의 문제이고, 검사의 문제가 아니다.',
    '',
    '위 세 가지에 확실히 해당할 때만 block 한다. 애매하면 pass 다.',
    '**사진에 실제로 보이는 것만 근거로 삼는다.** 파일명이나 사진의 출처를 짐작해서 판단하지 마라.',
    // 2026-11-20 사용자: "크림색 니트가 하늘색 어쩌고는 사진 설명이지 어느 부분이 AI 티인지 설명이 없다"
    'reason 은 **문제가 된 곳과 무엇이 문제인지만** 쓴다. 사진에 무엇이 찍혔는지, 옷차림·배경이 어떤지는 쓰지 않는다. pass 면 빈 문자열이다.',
    '  좋은 예: "왼쪽 옷걸이의 아시아나 윙 배지·줄무늬 스카프", "오른손 손가락이 여섯 개이고 컵과 녹아 붙음", "니트 색이 원본 크림색에서 하늘색으로 바뀜 · 바닥이 콘크리트에서 반짝이는 타일로 바뀜"',
    '  나쁜 예: "호텔 방 거울 앞에서 하늘색 스카프와 베이지 트렌치코트 차림으로 셀카를 찍었는데, …" — 사진 설명이다. 문제가 여럿이면 " · " 로 잇는다.',
    '',
    '## 카테고리 (판정과 별개로, pass/block 어느 쪽이든 매긴다)',
    CATEGORY_GUIDE,
    extraRules.trim() ? `\n## 추가 규칙\n${extraRules.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * 이번 사진의 사정 — 호출마다 다르다.
 * @param personOriginal 변형본이 아직 없는 인물 원본. 인물 사진은 얼굴을 바꾼 변형본으로만 올라가고 그 변형본을
 *   다시 검사하므로, 원본에서는 AI 티를 보지 않는다 (2026-11-14: 실제 원본 9장의 작은 명찰 글자 번짐을 AI 티로 읽고 영구 격리했다).
 */
function screenRequest(withVariant: boolean, personOriginal: boolean, person = false): string {
  return [
    person ? '인물 사진이다 — 카테고리는 인물용 키에서 고른다.' : '인물 없는 사진이다 — 카테고리는 인물용이 아닌 키에서 고른다.',
    withVariant
      ? '사진이 두 장이다. 첫째는 원본, **둘째가 실제로 올라갈 사진**(변형본)이다. 판정은 둘째 사진 기준이다.'
      : '사진이 한 장이다. 이 사진 기준으로 판정한다.',
    personOriginal
      ? '이 사진은 인물 원본이다. 얼굴을 바꾼 변형본으로 올라가고 변형본은 따로 다시 검사하므로, 이번에는 3번(AI 티)은 보지 않는다. 1·2번만 본다.'
      : '',
    '지침대로 판정해 screen_photo 툴로 답한다.',
  ]
    .filter(Boolean)
    .join('\n')
}

/* ── 검사 1장 ─────────────────────────────────────────────── */

/** Bind the verdict to the source bytes and human state observed before the AI call. */
export async function screenAsset(asset: MediaAssetRow): Promise<ScreenOutcome> {
  const checked = await recheck(asset.id)
  if (!checked.ok) throw new Error(checked.message)
  asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(asset.id) as MediaAssetRow
  const settings = getSettings()

  if (asset.kind !== 'image') {
    return finish(asset, 'skipped', null, [], '영상은 내용 검사를 하지 않습니다.')
  }
  if (!settings.media_screen_enabled) {
    return finish(asset, 'skipped', '설정에서 사진 검사가 꺼져 있습니다.', [])
  }
  if (!isClaudeConfigured()) {
    return finish(asset, 'skipped', 'Claude 키가 없어 검사를 건너뛰었습니다.', [])
  }

  const image = await toVisionInput(asset.path)
  if (!image) {
    return finish(asset, 'blocked', '이미지를 열 수 없어 검사하지 못했습니다.', ['unreadable'])
  }
  // 실제로 올라가는 것은 변형본이다 — AI 티는 변형본에서 생긴다 (2026-11-09 검토 전에는 원본만 봤다)
  const variantPath = asset.active_variant_id
    ? (getDb().prepare('SELECT path FROM media_variants WHERE id=? AND asset_id=?').get(asset.active_variant_id, asset.id) as { path: string } | undefined)?.path
    : undefined
  const variant = variantPath ? await toVisionInput(variantPath) : null
  if (variantPath && !variant) {
    return finish(asset, 'blocked', '올라갈 변형본을 열 수 없어 검사하지 못했습니다.', ['unreadable'])
  }

  const personOriginal = asset.subject === 'person' && !variant
  const verdict = await withRetry(
    () =>
      generateStructured(screenRequest(Boolean(variant), personOriginal, asset.subject === 'person'), VERDICT_SCHEMA, Verdict, {
        system: screenSystem(settings.media_screen_extra_rules),
        cacheSystem: true,
        images: variant ? [image, variant] : [image],
        // 기본 모델은 thinking 을 끌 수 없어 생각 토큰이 한도를 같이 쓴다. 1024 에서 사유가 잘렸다.
        maxTokens: 2048,
        toolName: 'screen_photo',
        toolDescription: '사진을 게시해도 되는지 판정한다.',
      }),
    2,
  )

  // 인물 원본의 AI 티는 판정에 넣지 않는다 (screenRequest 의 personOriginal) — 모델이 그래도 붙였을 때의 방어
  const flags = verdict.flags.filter((f): f is ScreenFlag => f in SCREEN_FLAGS && !(personOriginal && f === 'ai_look'))
  const reason = verdict.reason.trim() || null
  const category: Classified = {
    category: subjectCategory(asset.subject, verdict.category),
    region: isRegionKey(verdict.region) ? verdict.region : 'unknown',
    people: asset.subject === 'person' && isPeopleKey(verdict.people) ? verdict.people : null,
    hasText: asset.subject === 'person' && isTextMarkKey(verdict.has_text) ? verdict.has_text : null,
  }
  if (verdict.verdict === 'block' && personOriginal && flags.length === 0) {
    return finish(asset, 'passed', '인물 원본 — AI 티는 변형본에서 봅니다.', [], undefined, category)
  }
  if (verdict.verdict === 'block' && flags.includes('ai_look') && !flags.some((f) => f === 'uniform' || f === 'name')) {
    return handleAiLook(asset, reason ?? 'AI 로 만든 티가 납니다.', flags, category, Boolean(variant), verdict.text_only)
  }
  if (verdict.verdict === 'block') return finish(asset, 'blocked', reason ?? '검사에서 걸렀습니다.', flags, undefined, category)
  const passed = await finish(asset, 'passed', reason, flags, undefined, category)
  // 다시 만든 변형본이 통과했다 — 표시는 '다시 만들어 해결' 로 남긴다
  if (asset.ai_look_state === 'retrying' || asset.ai_look_state === 'failed') {
    getDb().prepare("UPDATE media_assets SET ai_look_state='fixed' WHERE id=? AND ai_look_state IN ('retrying','failed')").run(asset.id)
    logInfo('media', `AI 티를 원본에서 다시 만들어 해결했습니다: ${asset.filename}`)
  }
  return passed
}

/**
 * AI 티 — 바로 격리하지 않는다 (2026-11-10 사용자). 처음이면 원본에서 한 번만 다시 만들고(검사가 찾은 부분을 피하라고
 * 덧붙여), 다시 만든 것도 티가 나면 그때 격리한다. 다시 만드는 동안에는 게시에 쓰이지 않게 격리 상태로 둔다.
 * 사진 카드에는 ai_look_state 로 'AI 티' 표시가 남는다.
 */
async function handleAiLook(asset: MediaAssetRow, reason: string, flags: string[], category: Classified, judgedVariant: boolean, textOnly = false): Promise<ScreenOutcome> {
  const settings = getSettings()
  // 글자만 뭉개진 것은 다시 만들지 않는다 (2026-11-17 사용자) — 이미지 모델이 사진 전체를 다시 그려서, 명찰·스티커처럼
  // 또렷한 글자가 크게 찍힌 사진은 시험 10장에서 다시 만들어도 한 번도 고쳐지지 않았다. 비용만 두 번 든다.
  if (judgedVariant && textOnly) {
    const outcome = await finish(asset, 'blocked', `AI 티(글자): ${reason}`, flags, undefined, category)
    getDb().prepare("UPDATE media_assets SET ai_look_state='failed', ai_look_reason=? WHERE id=?").run(reason, asset.id)
    logInfo('media', `글자가 뭉개져 다시 만들지 않고 격리했습니다: ${asset.filename}`, { reason })
    return outcome
  }
  const canRetry = judgedVariant && !asset.ai_look_retried_at && settings.image_variation_enabled === true && isAzureImageConfigured()
  if (canRetry) {
    const outcome = await finish(asset, 'blocked', `AI 티: ${reason}`, flags, undefined, category)
    getDb().prepare(`UPDATE media_assets SET ai_look_state='retrying', ai_look_reason=?, ai_look_retried_at=${SQL_NOW} WHERE id=?`).run(reason, asset.id)
    const { enqueueVariation } = await import('@/lib/services/variation-queue')
    const queued = enqueueVariation(asset.id, { force: true, fix: { aiLook: reason } })
    if (!queued.ok) {
      getDb().prepare(`UPDATE media_assets SET ai_look_state='failed', screen_reason=? WHERE id=? AND ai_look_state='retrying'`)
        .run(`AI 티: ${reason}`, asset.id)
    }
    logInfo('media', `AI 티가 나서 원본에서 한 번 다시 만듭니다: ${asset.filename}`, { reason })
    return outcome
  }
  const outcome = await finish(asset, 'blocked',
    `AI 티: ${reason}`,
    flags, undefined, category)
  getDb().prepare('UPDATE media_assets SET ai_look_state=\'failed\', ai_look_reason=COALESCE(ai_look_reason, ?) WHERE id=?').run(reason, asset.id)
  return outcome
}

/** 판정과 같이 받은 카테고리·지역 */
type Classified = { category: CategoryKey | PersonCategoryKey; region: RegionKey; people?: PeopleKey | null; hasText?: TextMarkKey | null }

/** 인물 사진은 인물용 키, 인물 없는 사진은 그 밖의 키만 받는다. 엉뚱한 쪽 키가 오면 기타로 둔다 */
function subjectCategory(subject: string | null, key: string): CategoryKey | PersonCategoryKey {
  if (subject === 'person') return isPersonCategoryKey(key) ? key : 'person_etc'
  return isCategoryKey(key) ? key : 'etc'
}

/**
 * 이미 매겨진 카테고리는 덮지 않는다 — 비었거나, 나누기 전 예전 키(food·stewardess…)이거나, 인물 사진에 풍경용 키가
 * 붙은 것처럼 needsCategory 일 때만 채운다. @replace 는 부르는 쪽이 지금 값으로 계산하고, 조건부 갱신이 값이 그대로인지 본다.
 */
const FILL_CATEGORY_SQL = `category=CASE WHEN @replace AND @category IS NOT NULL THEN @category ELSE category END`

/**
 * 판정을 조건부로 기록한다. 파일과 게시 기록은 변경하지 않는다.
 * @param note skipped 사유처럼 화면 메모로 남길 문구 (reason 과 별개)
 * @param classified 이번 판정에서 같이 받은 카테고리·지역. 없으면 기존 값을 유지한다 —
 *   skipped 나 사람 승인/격리가 이미 매겨진 카테고리를 지우지 않게 하기 위해서다.
 */
async function finish(
  asset: MediaAssetRow,
  state: Exclude<ScreenState, 'pending'>,
  reason: string | null,
  flags: string[],
  note?: string,
  classified?: Classified,
): Promise<ScreenOutcome> {
  const db = getDb()
  if (!asset.source_sha256 || await fileDigest(asset.path).catch(() => null) !== asset.source_sha256) {
    await recheck(asset.id)
    throw new Error('검사 중 원본 파일이 변경됐습니다. 다시 검사하세요.')
  }
  db.transaction(() => {
    const blocked = assetLifecycleError(asset.id)
    if (blocked) throw new Error(blocked)
    const changed = db.prepare(`UPDATE media_assets SET screen_state=@state, screen_reason=@reason, screen_flags=@flags,
      screened_at=${SQL_NOW}, note=COALESCE(@note, note), ${FILL_CATEGORY_SQL}, region=COALESCE(region, @region), people=COALESCE(people, @people), has_text=COALESCE(has_text, @hasText)
      WHERE id=@id AND deleted_at IS NULL AND variation_token IS NULL AND source_sha256=@sha AND path=@path
      AND status=@status AND used_by_post_id IS @owner AND screen_state=@prevState AND screened_at IS @screened
      AND screen_reason IS @prevReason AND screen_flags IS @prevFlags AND subject IS @subject AND category IS @prevCategory AND note IS @prevNote
      AND active_variant_id IS @variant`)
      .run({ state, reason, flags: flags.length ? JSON.stringify(flags) : null, note: note ?? null,
        category: classified?.category ?? null, region: classified?.region ?? null, people: classified?.people ?? null, hasText: classified?.hasText ?? null, replace: +needsCategory(asset.subject, asset.category),
        id: asset.id, sha: asset.source_sha256, path: asset.path, status: asset.status, owner: asset.used_by_post_id,
        prevState: asset.screen_state, screened: asset.screened_at, prevReason: asset.screen_reason, prevFlags: asset.screen_flags,
        subject: asset.subject, prevCategory: asset.category, prevNote: asset.note, variant: asset.active_variant_id })
    if (!changed.changes) throw new Error('검사 중 자산 상태가 변경돼 이전 판정을 반영하지 않았습니다.')
    if (state === 'blocked') invalidateAssetPosts(asset.id, '첨부 사진이 격리됐습니다. 사진과 본문을 다시 확인하세요.')
  })()

  return { assetId: asset.id, filename: asset.filename, state, reason, flags }
}

/* ── 여러 장 ──────────────────────────────────────────────── */

/** 한 번에 붙이는 동시 요청 수. 비전 호출이라 무겁고, Bedrock 쪽 429 도 피해야 한다. */
const CONCURRENCY = 3

/**
 * Bedrock 이 받지 못하는 상태(과부하·한도). 2026-11-13~14 에 503 이 몇 시간 이어졌는데, 그동안 하루 검사가 200장을
 * 장당 두 번씩 보내 전부 실패했다. 이 오류가 TRIP 번 이어지면 그 회차는 새 사진을 집지 않는다.
 * (claude 클라이언트의 ClaudeError.status 를 본다 — 테스트 목업이 클라이언트를 통째로 바꿔도 깨지지 않게 여기서 판별한다)
 */
const OVERLOAD_STATUSES = new Set([429, 503, 529])
const OVERLOAD_TRIP = 3
export function isOverloadError(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null && 'status' in e ? (e as { status: unknown }).status : null
  return typeof status === 'number' && OVERLOAD_STATUSES.has(status)
}

export type ScreenRunResult = {
  passed: number
  blocked: number
  skipped: number
  failed: number
  /** 남아 있는 미검사 장수(skip 으로 뺀 것 제외). 0 이 아니면 다음 회차에서 이어 한다 */
  remaining: number
  blockedExamples: { filename: string; reason: string | null }[]
  /** Bedrock 과부하가 이어져 이 회차를 일찍 접었다 */
  overloaded: boolean
  /** 과부하가 아닌 이유로 실패한 사진 — 같은 전체 검사 안에서 다시 집지 않는다 */
  failedIds: number[]
  lastError: string | null
}

const PENDING_SQL = `deleted_at IS NULL AND variation_token IS NULL AND status='inbox' AND set_aside_at IS NULL AND screen_state='pending'`

export function countPendingScreen(skip?: ReadonlySet<number>): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS c FROM media_assets WHERE ${PENDING_SQL} AND id NOT IN (SELECT value FROM json_each(?))`)
    .get(JSON.stringify([...(skip ?? [])])) as { c: number }
  return row.c
}

export function countScreenStates(): Record<ScreenState, number> {
  const rows = getDb()
    .prepare(`SELECT screen_state, COUNT(*) AS c FROM media_assets WHERE deleted_at IS NULL AND status='inbox' AND set_aside_at IS NULL GROUP BY screen_state`)
    .all() as { screen_state: ScreenState; c: number }[]
  const out: Record<ScreenState, number> = { pending: 0, passed: 0, blocked: 0, skipped: 0 }
  for (const r of rows) out[r.screen_state] = r.c
  return out
}

type ScreenRunHooks = {
  stop?: () => boolean
  onDone?: (ok: boolean) => void
  /** 이번 전체 검사에서 이미 실패한 사진 — 다시 집지 않는다 (ORDER BY id 라 맨 앞에서 매 회차 같은 사진을 되풀이했다) */
  skip?: ReadonlySet<number>
}

/**
 * 아직 검사하지 않은 사진을 검사한다 (하루 1회 잡 + 사람이 누르는 '전체 검사').
 *
 * `limit` 을 두는 이유: 273장을 한 번에 돌리면 30분 넘게 붙잡고 있게 된다. 잡은 매일 돌아
 * 남은 것을 이어서 처리하고, 잘린 장수는 로그에 남겨 조용한 누락이 되지 않게 한다.
 */
export async function screenPending(limit = 200, run: ScreenRunHooks = {}): Promise<ScreenRunResult> {
  const skipJson = JSON.stringify([...(run.skip ?? [])])
  const queue = getDb()
    .prepare(`SELECT * FROM media_assets WHERE ${PENDING_SQL} AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT ?`)
    .all(skipJson, limit) as MediaAssetRow[]

  const result: ScreenRunResult = {
    passed: 0,
    blocked: 0,
    skipped: 0,
    failed: 0,
    remaining: 0,
    blockedExamples: [],
    overloaded: false,
    failedIds: [],
    lastError: null,
  }
  if (queue.length === 0) return result

  let cursor = 0
  let overloadStreak = 0
  const worker = async () => {
    while (cursor < queue.length) {
      // 취소하면 새로 집지 않는다. 이미 보내 둔 것은 끝까지 받는다 (중간에 끊으면 비용만 나간다)
      if (run.stop?.() || result.overloaded) break
      const asset = queue[cursor++]
      try {
        const out = await screenAsset(asset)
        overloadStreak = 0
        result[out.state]++
        run.onDone?.(true)
        if (out.state === 'blocked' && result.blockedExamples.length < 5) {
          result.blockedExamples.push({ filename: out.filename, reason: out.reason })
        }
      } catch (e) {
        // 실패는 pending 으로 남겨 다음 회차에 다시 본다 (통과로 넘기지 않는다)
        result.failed++
        result.lastError = e instanceof Error ? e.message : String(e)
        run.onDone?.(false)
        if (isOverloadError(e)) {
          if (++overloadStreak >= OVERLOAD_TRIP) result.overloaded = true
        } else {
          overloadStreak = 0
          result.failedIds.push(asset.id)
        }
        // 과부하가 이어질 때 장마다 경고를 남기면 로그가 수백 줄 쌓인다 — 회차 요약에 모은다
        if (!result.overloaded) logWarn('media', `사진 검사 실패 — 다음 회차에 다시 봅니다: ${asset.filename}`, { error: e })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))

  const skipAfter = new Set([...(run.skip ?? []), ...result.failedIds])
  result.remaining = countPendingScreen(skipAfter)
  logInfo(
    'media',
    `사진 검사: 통과 ${result.passed}개, 격리 ${result.blocked}개` +
      (result.skipped ? `, 건너뜀 ${result.skipped}개` : '') +
      (result.failed ? `, 실패 ${result.failed}개` : '') +
      (result.overloaded ? ' — Bedrock 과부하가 이어져 이번 회차를 멈췄습니다' : '') +
      (result.remaining ? ` (남은 ${result.remaining}개는 다음 회차)` : ''),
    {
      blocked: result.blockedExamples.length ? result.blockedExamples : undefined,
      lastError: result.overloaded ? result.lastError : undefined,
    },
  )
  return result
}

/**
 * 전체 검사 진행 — 화면이 "340 / 1911장" 을 그린다.
 * total 은 끝낸 장수 + 지금 남은 장수로 그때그때 계산한다 — 검사 도중 스캔으로 2,100장이 들어왔는데
 * 시작할 때 값(669)에 묶여 있었다 (2026-11-14).
 */
export type BulkScreenProgress = {
  running: boolean
  total: number
  done: number
  failed: number
  cancelling: boolean
  /** 과부하로 쉬는 중이면 다시 시작할 시각 (ISO) */
  waitingUntil: string | null
  /** 끝나지 못하고 멈춘 이유. 다 끝났거나 사람이 취소했으면 null */
  stopped: string | null
}

type BulkRun = BulkScreenProgress & { skip: Set<number> }

/** 과부하로 접힌 회차 뒤 쉬는 시간. 다 쉬어도 계속 과부하면 멈추고 화면에 이유를 남긴다 */
const OVERLOAD_PAUSES_MS = [60_000, 5 * 60_000, 15 * 60_000]

async function pauseUnless(ms: number, stop: () => boolean): Promise<void> {
  for (let left = ms; left > 0 && !stop(); left -= 1000) {
    await new Promise((r) => setTimeout(r, Math.min(1000, left)))
  }
}

/**
 * 사람이 '전체 검사' 를 누른 경우. 남은 것을 전부 볼 때까지(또는 취소할 때까지) 이어 돈다.
 *
 * `void` 로 띄우고 기다리지 않는다 — 수백 장이면 수십 분이라 Server Action 안에서 끝낼 수 없다.
 * 화면은 bulkScreenProgress() 를 물어 진행을 그린다.
 *
 * 하루 자동 검사가 돌고 있으면 그 회차에 새 사진을 그만 집으라고 알리고, 끝나기를 기다렸다가 시작한다 —
 * 둘이 같은 사진을 동시에 집으면 같은 비용이 두 번 나간다.
 */
export function startBulkScreen(): { started: boolean; pending: number } {
  const pending = countPendingScreen()
  if (globalThis.__threadsAutoScreenRun?.running) return { started: false, pending }
  if (pending === 0) return { started: false, pending: 0 }

  const run: BulkRun = { running: true, total: pending, done: 0, failed: 0, cancelling: false, waitingUntil: null, stopped: null, skip: new Set() }
  globalThis.__threadsAutoScreenRun = run
  // 서버가 꺼져도 켜질 때 이어서 검사하도록 적어 둔다 (끝나거나 취소하면 지운다)
  saveResume('bulk-screen', { startedAt: new Date().toISOString() })
  void (async () => {
    try {
      const daily = globalThis.__threadsAutoScreenDaily
      if (daily) {
        globalThis.__threadsAutoScreenYield = true
        await daily.catch(() => {})
      }
      // 회차를 나눠 돈다 — 한 배치가 실패해도 다음 배치가 이어서 진행된다.
      let pauses = 0
      while (!run.cancelling) {
        const r = await screenPending(30, {
          stop: () => run.cancelling,
          onDone: (ok) => { if (ok) run.done++ },
          skip: run.skip,
        })
        for (const id of r.failedIds) run.skip.add(id)
        run.failed = run.skip.size
        const progressed = r.passed + r.blocked + r.skipped > 0
        if (r.overloaded) {
          if (progressed) pauses = 0
          if (pauses >= OVERLOAD_PAUSES_MS.length) {
            run.stopped = 'Bedrock 과부하가 이어져 검사를 멈췄습니다. 남은 사진은 잠시 뒤 다시 누르거나 다음 자동 검사 때 봅니다.'
            break
          }
          const ms = OVERLOAD_PAUSES_MS[pauses++]
          run.waitingUntil = new Date(Date.now() + ms).toISOString()
          logWarn('media', `Bedrock 과부하 — 사진 검사를 ${Math.round(ms / 60_000)}분 쉬고 이어 합니다`, { lastError: r.lastError })
          await pauseUnless(ms, () => run.cancelling)
          run.waitingUntil = null
          continue
        }
        pauses = 0
        if (r.remaining === 0) break
        // 한 회차에서 하나도 못 봤으면(전부 실패) 멈춘다 — 같은 실패를 끝없이 되풀이하지 않게
        if (!progressed) {
          run.stopped = `한 회차 ${r.failed}장이 모두 실패해 멈췄습니다: ${r.lastError ?? '알 수 없는 오류'}`
          break
        }
      }
      if (run.cancelling) logInfo('media', `전체 사진 검사 취소: ${run.done}장까지 검사`)
      else if (run.stopped) logWarn('media', `전체 사진 검사 중단: ${run.stopped}`, { done: run.done })
    } catch (e) {
      run.stopped = '검사 중 예외로 멈췄습니다. 활동 로그를 확인하세요.'
      logError('media', '전체 사진 검사 중 예외', { error: e })
    } finally {
      run.running = false
      run.waitingUntil = null
      run.total = run.done + countPendingScreen()
      clearResume('bulk-screen')
    }
  })()
  return { started: true, pending }
}

/**
 * 하루 자동 검사 한 회차. 전체 검사가 돌고 있으면 그쪽이 다 보므로 돌지 않는다(null).
 * 돌던 중에 전체 검사가 시작되면 새 사진을 그만 집고 넘겨준다.
 */
export async function screenDaily(limit = 200): Promise<ScreenRunResult | null> {
  if (isBulkScreenRunning() || globalThis.__threadsAutoScreenDaily) return null
  globalThis.__threadsAutoScreenYield = false
  const job = screenPending(limit, { stop: () => globalThis.__threadsAutoScreenYield === true })
  globalThis.__threadsAutoScreenDaily = job
  try {
    return await job
  } finally {
    globalThis.__threadsAutoScreenDaily = undefined
    globalThis.__threadsAutoScreenYield = false
  }
}

/** 켜질 때 — 꺼지기 전에 돌던 전체 검사를 남은 사진부터 이어서 한다 */
export function resumeBulkScreen(): boolean {
  if (!loadResume('bulk-screen')) return false
  clearResume('bulk-screen')
  const r = startBulkScreen()
  if (r.started) logInfo('media', `서버를 다시 켜 사진 검사를 이어서 합니다 (남은 ${r.pending}장)`)
  return r.started
}

/** 전체 검사를 멈춘다. 지금 보내 둔 몇 장은 끝까지 받고 멈춘다. */
export function cancelBulkScreen(): boolean {
  const run = globalThis.__threadsAutoScreenRun
  if (!run?.running) return false
  run.cancelling = true
  return true
}

export function isBulkScreenRunning(): boolean {
  return globalThis.__threadsAutoScreenRun?.running === true
}

export function bulkScreenProgress(): BulkScreenProgress {
  const run = globalThis.__threadsAutoScreenRun
  if (!run) return { running: false, total: 0, done: 0, failed: 0, cancelling: false, waitingUntil: null, stopped: null }
  return {
    running: run.running, done: run.done, failed: run.failed, cancelling: run.cancelling,
    waitingUntil: run.waitingUntil, stopped: run.stopped,
    total: run.running ? run.done + countPendingScreen() : run.total,
  }
}

declare global {
  // dev HMR 로 모듈이 다시 평가돼도 같은 실행이 두 번 뜨지 않게 전역에 둔다
  var __threadsAutoScreenRun: BulkRun | undefined
  /** 하루 자동 검사가 돌고 있으면 그 회차 */
  var __threadsAutoScreenDaily: Promise<ScreenRunResult> | undefined
  /** 전체 검사가 시작돼 하루 자동 검사에게 새 사진을 그만 집으라고 알린다 */
  var __threadsAutoScreenYield: boolean | undefined
  var __threadsAutoCategorizing: boolean | undefined
  var __threadsAutoCategorizeState: CategorizeState | undefined
}

/* ── 분류 백필 ─────────────────────────────────────────────── */

/**
 * 카테고리·지역은 사진 검사와 같이 정해지지만, 그 기능이 생기기 **전에** 검사를 마친 사진은 비어 있고
 * 검사를 다시 받지도 않는다 (pending 이 아니므로). 그 사진들만 분류 전용 호출로 채운다.
 * - 카테고리: 비어 있거나 나누기 전 예전 키(food·animal…)일 때만 채운다. 이미 하위 키면 덮지 않는다.
 * - 지역: 비어 있을 때만 채운다.
 *
 * 인물 유무(subject)는 AI 가 정하지 않는다. 사용자가 파일을 넣는 폴더(inbox /
 * inbox_person)가 유일한 근거다 — 전에는 여기서 has_person 을 물어 채웠는데, 강아지와
 * 풍경 사진이 인물로 분류돼 '인물' 탭에 섞였다. 사람이 넣을 때 이미 아는 사실을 AI 에게
 * 다시 묻는 구조 자체가 틀렸다.
 *
 * 검사(1400px)보다 작게 보낸다 — 주제는 사진 전체의 성질이다. 다만 지역은 간판 글자를 읽어야 해서 1024px 로 본다.
 */

const Classify = z.object({
  category: z.string().default('etc'),
  region: z.string().default('unknown'),
  people: z.string().optional(),
  has_text: z.string().optional(),
})

const CLASSIFY_SCHEMA = {
  type: 'object' as const,
  properties: {
    category: { type: 'string', enum: [...CATEGORY_KEYS, ...PERSON_CATEGORY_KEYS], description: '사진 주제 카테고리 키 (인물 사진이면 인물용 키)' },
    region: { type: 'string', enum: REGION_KEYS, description: '찍은 곳 키. 근거가 없으면 unknown' },
    people: { type: 'string', enum: ['one', 'multi', 'faceless'], description: '인물 사진에 나오는 사람 수 — 1명이면 one, 2명 이상이면 multi, 얼굴이 아예 없고 다리·몸·팔만 나오면 faceless. 인물 없는 사진이면 생략' },
    has_text: { type: 'string', enum: ['overlay', 'scene', 'no'], description: '인물 사진의 글자 — 사람이 사진 위에 넣은 문구·캡션·날짜·텍스트 스티커·낙서가 있으면 overlay, 그것은 없고 원래 찍힌 간판·스티커·로고·화면 글자(명찰·사원증 제외)가 또렷하면 scene, 둘 다 없으면 no. 인물 없는 사진이면 생략' },
  },
  required: ['category', 'region'],
}

/** 분류 지침 — 매번 같으므로 system 에 두고 캐시한다. 인물·인물 없음의 차이는 요청 글에 둔다 */
const CLASSIFY_SYSTEM = `이 사진의 주제 카테고리와 찍은 곳(인물 사진이면 사람 수와 글자 유무도)을 고른다.\n${CATEGORY_GUIDE}`

/**
 * 분류를 매길 대상 — 카테고리가 비었거나 지금 쓰는 키가 아닌 것(나누기 전 키, 인물 사진에 붙은 풍경용 키), 또는 지역이 빈 것.
 * 인물 사진도 넣는다 (2026-11-15) — 어디서 무엇을 하는 사진인지(기내 근무·호텔·사복…)로 나눠 쓴다.
 */
const UNCATEGORIZED_SQL = `deleted_at IS NULL AND variation_token IS NULL AND status='inbox' AND set_aside_at IS NULL AND kind='image'
    AND screen_state IN ('passed','skipped')
    AND (region IS NULL OR category IS NULL OR (subject='person' AND (people IS NULL OR has_text IS NULL))
      OR (subject='person' AND category NOT IN (SELECT value FROM json_each(@personKeys)))
      OR ((subject IS NULL OR subject='scene') AND category NOT IN (SELECT value FROM json_each(@sceneKeys))))`

const KEY_PARAMS = { sceneKeys: JSON.stringify(CATEGORY_KEYS), personKeys: JSON.stringify(PERSON_CATEGORY_KEYS) }

/** 카테고리·지역을 다시 매겨야 하는, 게시에 쓰일 수 있는 사진 수 (인물·인물 없음 모두). */
export function countUncategorized(): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS c FROM media_assets WHERE ${UNCATEGORIZED_SQL}`)
    .get(KEY_PARAMS) as { c: number }
  return row.c
}

async function categorizeAsset(asset: MediaAssetRow): Promise<void> {
  const blocked = assetLifecycleError(asset.id)
  if (blocked) throw new Error(blocked)
  const hash = await fileDigest(asset.path)
  if (!asset.source_sha256 || asset.source_sha256 !== hash) {
    await recheck(asset.id)
    return
  }
  const image = await toVisionInput(asset.path, 1024)
  if (!image) throw new Error('이미지를 열 수 없습니다.')
  const person = asset.subject === 'person'
  const out = await withRetry(
    () =>
      generateStructured(
        `${person ? '인물 사진이다 — 카테고리는 인물용 키에서 고른다.' : '인물 없는 사진이다 — 카테고리는 인물용이 아닌 키에서 고른다.'}\n이 사진을 분류해 classify_photo 툴로 답한다.`,
        CLASSIFY_SCHEMA, Classify, {
          system: CLASSIFY_SYSTEM,
          cacheSystem: true,
          images: [image],
          maxTokens: 2048,
          toolName: 'classify_photo',
          toolDescription: '사진의 주제 카테고리와 찍은 곳을 고른다.',
        }),
    2,
  )
  const category = subjectCategory(asset.subject, out.category)
  const region: RegionKey = isRegionKey(out.region) ? out.region : 'unknown'
  const people: PeopleKey | null = person && isPeopleKey(out.people) ? out.people : null
  const hasText: TextMarkKey | null = person && isTextMarkKey(out.has_text) ? out.has_text : null
  if (await fileDigest(asset.path).catch(() => null) !== hash || assetLifecycleError(asset.id)) return
  // Human classifications and source changes win over a late AI response.
  getDb()
    .prepare(`UPDATE media_assets SET ${FILL_CATEGORY_SQL}, region=COALESCE(region, @region), people=COALESCE(people, @people), has_text=COALESCE(has_text, @hasText) WHERE id=@id AND ${UNCATEGORIZED_SQL}
      AND source_sha256=@sha AND path=@path AND screened_at IS @screened AND screen_state=@screen AND subject IS @subject AND category IS @prevCategory`)
    .run({ category, region, people, hasText, replace: +needsCategory(asset.subject, asset.category), ...KEY_PARAMS, id: asset.id, sha: hash, path: asset.path,
      screened: asset.screened_at, screen: asset.screen_state, subject: asset.subject, prevCategory: asset.category })
}

/**
 * 진행 상황. 실행은 요청 밖(void)에서 돌고 화면은 **다른 요청**으로 물어 오므로,
 * 실행 루프와 폴링이 같은 객체를 보도록 전역에 둔다. cancel 은 취소 요청 플래그 —
 * 워커가 다음 장으로 넘어가기 전에 확인하고 멈춘다 (진행 중이던 호출은 마저 끝낸다).
 */
type CategorizeState = { total: number; done: number; failed: number; cancel: boolean }

export type CategorizeProgress = { running: boolean; total: number; done: number; failed: number }

/** 화면 폴링용 진행 상황. 돌고 있지 않으면 마지막 실행의 결과가 남아 있다. */
export function categorizeProgress(): CategorizeProgress {
  const s = globalThis.__threadsAutoCategorizeState
  return {
    running: isBulkCategorizeRunning(),
    total: s?.total ?? 0,
    done: s?.done ?? 0,
    failed: s?.failed ?? 0,
  }
}

/** 진행 중인 분류를 멈춘다. 이미 매겨진 분류는 남는다 — 다음에 이어서 하면 된다. */
export function cancelBulkCategorize(): { ok: boolean; message: string } {
  const s = globalThis.__threadsAutoCategorizeState
  if (!globalThis.__threadsAutoCategorizing || !s) {
    return { ok: false, message: '진행 중인 분류가 없습니다.' }
  }
  s.cancel = true
  return { ok: true, message: '취소했습니다. 진행 중이던 사진까지만 마치고 멈춥니다.' }
}

/**
 * 분류가 비어 있는 사진을 전부 분류한다 (백그라운드). 검사 백필과 같은 패턴 —
 * 장수가 많으면 Server Action 안에서 끝낼 수 없어 띄워 두고 화면이 진행 상황을 폴링한다.
 * Bedrock 과부하가 이어지면 검사와 같이 1·5·15분 쉬었다 이어 하고, 그래도 안 되면 멈춘다.
 */
export function startBulkCategorize(): { started: boolean; pending: number } {
  const pending = countUncategorized()
  if (globalThis.__threadsAutoCategorizing) return { started: false, pending }
  if (pending === 0) return { started: false, pending: 0 }

  globalThis.__threadsAutoCategorizing = true
  const state: CategorizeState = { total: pending, done: 0, failed: 0, cancel: false }
  globalThis.__threadsAutoCategorizeState = state
  void (async () => {
    try {
      const queue = getDb()
        .prepare(`SELECT * FROM media_assets WHERE ${UNCATEGORIZED_SQL} ORDER BY id`)
        .all(KEY_PARAMS) as MediaAssetRow[]
      state.total = queue.length

      let cursor = 0
      let overloadStreak = 0
      let pauses = 0
      let pausing: Promise<void> | null = null
      let stopped = false
      // 과부하로 못 본 사진은 다시 줄에 세운다 (동시 작업자가 cursor 를 이미 넘겼을 수 있어 되돌리지 않는다)
      const retry: MediaAssetRow[] = []
      const worker = async () => {
        while ((cursor < queue.length || retry.length) && !stopped) {
          if (state.cancel) return
          if (pausing) { await pausing; continue }
          const asset = retry.pop() ?? queue[cursor++]
          try {
            await categorizeAsset(asset)
            state.done++
            overloadStreak = 0
            pauses = 0
          } catch (e) {
            if (isOverloadError(e)) {
              retry.push(asset)
              if (++overloadStreak >= OVERLOAD_TRIP && !pausing) {
                if (pauses >= OVERLOAD_PAUSES_MS.length) { stopped = true; return }
                const ms = OVERLOAD_PAUSES_MS[pauses++]
                logWarn('media', `Bedrock 과부하 — 카테고리 분류를 ${Math.round(ms / 60_000)}분 쉬고 이어 합니다`)
                pausing = pauseUnless(ms, () => state.cancel).then(() => { pausing = null; overloadStreak = 0 })
              }
              continue
            }
            state.failed++
            logWarn('media', `카테고리 분류 실패: ${asset.filename}`, { error: e })
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))

      const failed = state.failed ? `, 실패 ${state.failed}장` : ''
      logInfo(
        'media',
        state.cancel
          ? `카테고리 분류 취소: ${state.done}/${state.total}장까지 완료${failed}`
          : stopped
            ? `카테고리 분류 중단 — Bedrock 과부하가 이어졌습니다: ${state.done}/${state.total}장까지 완료${failed}`
            : `카테고리 분류: ${state.done}장 완료${failed}`,
      )
    } catch (e) {
      logError('media', '카테고리 분류 중 예외', { error: e })
    } finally {
      globalThis.__threadsAutoCategorizing = false
    }
  })()
  return { started: true, pending }
}

export function isBulkCategorizeRunning(): boolean {
  return globalThis.__threadsAutoCategorizing === true
}

/**
 * 이 게시물에 붙은 사진 중 격리된 것이 있으면 사유를 돌려준다 (없으면 null).
 *
 * 게이트를 배정 한 곳에만 두면 구멍이 남는다: 사진은 배정된 **뒤에도** 판정이 뒤집힐 수 있고
 * (사람이 격리하거나, 더 나은 해상도로 다시 판정하거나), 배정 시점에 이미 붙어 있던
 * 사진은 검사를 거치지 않았다. 게시 직전에 한 번 더 본다.
 */
export function blockedAttachmentReason(postId: number): string | null {
  const row = getDb()
    .prepare(
      `SELECT a.filename, a.screen_reason FROM post_media m
         JOIN media_assets a ON a.id=m.asset_id OR (m.asset_id IS NULL AND a.path=m.local_path)
        WHERE m.post_id=? AND (a.screen_state='blocked' OR a.deleted_at IS NOT NULL)
        LIMIT 1`,
    )
    .get(postId) as { filename: string; screen_reason: string | null } | undefined
  if (row) return `${row.filename} 이 사진 검사에서 격리된 사진입니다: ${shortScreenReason(row.screen_reason) ?? '사유 없음'}`
  // 확인하지 않은 인물 사진은 이미 글에 붙어 있어도 올리지 않는다
  const person = getDb()
    .prepare(
      `SELECT a.id FROM post_media m
         JOIN media_assets a ON a.id=m.asset_id OR (m.asset_id IS NULL AND a.path=m.local_path)
        WHERE m.post_id=? AND NOT ${personConfirmedSql('a.')}
        LIMIT 1`,
    )
    .get(postId) as { id: number } | undefined
  return person ? `확인하지 않은 인물 사진(#${person.id})입니다. 미디어에서 '게시 확인'을 누른 뒤 다시 게시하세요.` : null
}

/* ── 사람이 손으로 고치는 경로 ──────────────────────────────── */

/**
 * 격리를 사람이 풀어 준다. AI 가 잘못 막은 사진을 되살리는 유일한 경로다.
 * 다시 검사하면 또 막힐 수 있으므로 판정을 'passed' 로 고정하고 사유를 남긴다.
 */
export async function approveBlocked(assetId: number): Promise<{ ok: boolean; message: string }> {
  const db = getDb()
  const checked = await recheck(assetId)
  if (!checked.ok) return checked
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }

  try {
    const outcome = await finish(asset, 'passed', '사람이 직접 통과시켰습니다.', [])
    // 격리 이력 (2026-11-23 사용자) — 풀어 준 뒤에도 인물·인물 없음 메뉴에서 왜 격리됐었는지 보이게 짧은 사유를 남긴다
    if (asset.screen_state === 'blocked') {
      db.prepare("UPDATE media_assets SET released_reason=? WHERE id=? AND screen_state='passed'")
        .run(shortScreenReason(asset.screen_reason) ?? '사유 기록 없음', asset.id)
    }
    return { ok: true, message: `${outcome.filename} 을 통과 처리했습니다. 파일 위치는 그대로 유지합니다.` }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** 통과한 사진을 사람이 다시 격리한다. */
export async function blockAsset(assetId: number, reason: string): Promise<{ ok: boolean; message: string }> {
  const checked = await recheck(assetId)
  if (!checked.ok) return checked
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }

  try {
    const outcome = await finish(asset, 'blocked', reason.trim() || '사람이 직접 격리했습니다.', [])
    return { ok: true, message: `${outcome.filename} 을 격리 처리했습니다. 파일 위치는 그대로 유지합니다.` }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** 격리 파일의 표시용 경로 — 화면에서 "어디 있는지" 를 알려 주기 위해. */
export function blockedDirLabel(): string {
  return '원래 파일 위치 (파일 이동 없이 격리)'
}
