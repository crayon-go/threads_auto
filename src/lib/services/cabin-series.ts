/**
 * '승무원만 아는 기내 TMI' 시리즈 (2026-11-19 사용자: 2일에 한 번).
 *
 * 왜 소재를 코드가 고르나: 모델에게 맡겼더니 다섯 번 모두 같은 소재(화장실 재떨이)를 골랐다 — 가장 먼저 떠오르는 것 하나로 몰린다.
 * 그래서 널리 알려진 사실만 미리 적어 둔 목록에서 아직 안 쓴 것을 순서대로 고르고, 모델은 그 사실 범위 안에서만 쓴다.
 * 개인 일화를 지어내게 하지 않는다 — 디테일이 틀리면 들통난다 ("일하는 중에 이 사진을 어떻게 찍어줬을까" 댓글).
 *
 * 반응이 가장 좋았던 글이 전부 이런 글이었다: 점프싯 72,000 · 승무원 침대 2,555 · 갤리 1,427 (조회).
 * 글만 있는 승무원 정보 글에는 이상한 댓글이 없었다 (인물 사진 글에만 몰렸다) — 그래서 이 시리즈는 글만 올린다.
 */
import { logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { getSettings, setSetting } from '@/lib/settings'

export const CABIN_KIND = 'cabin'
/** 많은 사람이 실제로 찾아보는 흔한 주제어 하나 — 시리즈의 주제를 한곳에 모은다 */
export const CABIN_TAG = '승무원'

type Topic = { key: string; fact: string; /** 이미 올린 글에 같은 소재가 있는지 */ match: RegExp }

/**
 * 소재 목록. fact 는 널리 알려진 사실만, 수치·특정 항공사 규정 없이 적는다. 보안 절차는 넣지 않는다.
 * 이미 올린 소재(점프싯, 승무원 침대, 갤리에서 밥 먹기, 픽업, 착륙 때 조명)는 뺐다.
 *
 * 앞에서부터 순서대로 쓴다. 손님은 못 보고 승무원만 겪는 '커튼 뒤' 소재를 앞에, 승객 쪽 상식을 뒤에 둔다 (2026-11-22).
 * 반응이 좋았던 글(점프싯·침대칸·갤리)은 전부 커튼 뒤였고, 창문 구멍처럼 인터넷에 흔한 승객 상식은 누구나 쓸 수 있어
 * 전직이라는 게 드러나지 않는다 — 그 글에 "너 전직 아니지?" 댓글이 달렸다.
 */
export const CABIN_TOPICS: Topic[] = [
  // ── 커튼 뒤 — 승무원만 겪는 것
  { key: 'crew_shoes', match: /기내화|굽\s*낮은\s*(신발|구두)/,
    fact: '승무원은 기내에서 신발을 갈아 신는다 — 탑승할 때는 구두를 신고, 서비스를 시작하면 굽 낮은 기내화로 바꾼다. 오래 서서 걸어 다니는 일이라서다' },
  { key: 'crew_rotation', match: /교대로\s*(쉬|휴식)|번갈아\s*(쉬|휴식)/,
    fact: '장거리 비행에서 승무원은 교대로 쉰다 — 조를 나눠서 한 조가 쉬는 동안 다른 조가 기내를 지킨다. 그래서 밤 비행에도 기내에는 늘 깨어 있는 승무원이 있다' },
  { key: 'meal_reheat', match: /기내식.{0,20}(데우|데워|오븐)|오븐.{0,20}기내식/,
    fact: '기내식은 비행기 안에서 요리하는 게 아니다 — 땅에서 다 만들어 실은 걸 갤리 오븐에 데워서 낸다. 그래서 식사 서비스 전에는 갤리가 오븐 열기로 후끈하다' },
  { key: 'cart_brake', match: /카트.{0,20}(브레이크|페달)/,
    fact: '기내 카트에는 발로 밟는 브레이크가 있다 — 음료와 식사가 가득 차면 꽤 무거워서, 세울 때마다 발로 밟아 고정한다. 흔들릴 때 카트가 굴러가지 않게 하려는 것' },
  { key: 'swollen_legs', match: /압박\s*스타킹|다리.{0,10}(붓|부어)/,
    fact: '장거리 비행이 끝나면 다리가 퉁퉁 붓는다 — 기압이 낮은 곳에서 오래 서 있어서다. 그래서 압박 스타킹을 신는 승무원이 많다' },
  { key: 'briefing', match: /브리핑/,
    fact: '비행 전에 승무원끼리 모여 브리핑을 한다 — 그날 손님 수, 도움이 필요한 손님, 서비스 순서를 맞춰 보고, 비상 상황 절차를 서로 묻고 답하며 확인한다' },
  { key: 'layover', match: /레이오버/,
    fact: '해외에 도착하면 승무원은 그 도시 호텔에서 쉬다가 돌아오는 비행을 한다 — 이걸 레이오버라고 한다. 시차 때문에 낮에 자고 새벽에 눈이 떠지는 일이 흔하다' },
  { key: 'crew_hair', match: /쪽머리|실핀|머리\s*망|헤어\s*망/,
    fact: '승무원 쪽머리는 망과 실핀 여러 개로 고정한다 — 긴 비행 내내 움직여도 흐트러지지 않게 하려는 것이라, 비행이 끝나고 핀을 빼면 머리가 얼얼하다' },
  { key: 'silent_review', match: /점프싯.{0,60}(절차|되짚)|비상\s*(상황\s*)?절차.{0,20}되짚/,
    fact: '이착륙 때 승무원이 점프싯에 앉아 말없이 앞을 보고 있는 시간 — 머릿속으로 비상 상황 절차를 순서대로 되짚어 보는 시간이다' },
  { key: 'galley_latch', match: /잠금쇠|래치|잠금\s*장치/,
    fact: '갤리의 서랍·카트·문에는 전부 잠금쇠가 달려 있다 — 이착륙 전에 승무원이 하나씩 손으로 눌러 잠겼는지 확인한다. 안 잠그면 흔들릴 때 튀어나온다' },
  { key: 'crew_harness', match: /어깨\s*(끈|벨트)|하네스/,
    fact: '승무원 좌석의 벨트는 손님 벨트와 다르다 — 허리만이 아니라 어깨까지 내려오는 벨트를 맨다. 비상시에 바로 일어나 움직여야 하는 사람이라 더 단단히 고정한다' },
  { key: 'chime', match: /딩\s*소리|딩동|차임/,
    fact: '기내에서 들리는 "딩" 소리에는 뜻이 있다 — 벨트 표시가 바뀌었다는 알림이기도 하고, 승무원끼리 또는 조종실에서 승무원을 부르는 신호이기도 하다. 소리가 몇 번 나는지에 따라 뜻이 달랐다' },
  { key: 'boarding_greeting', match: /탑승.{0,24}(인사|살피|훑)/,
    fact: '탑승할 때 승무원이 인사하며 손님을 살피는 이유 — 몸이 불편하거나 도움이 필요한 분, 비상시에 도와줄 수 있는 분이 어디 앉는지 그때 눈여겨본다' },
  { key: 'dry_cabin', match: /기내.{0,12}건조|건조.{0,20}(립밤|핸드크림)/,
    fact: '기내가 유난히 건조한 이유 — 높은 하늘의 공기에는 수분이 거의 없어서다. 그래서 승무원들은 립밤과 핸드크림을 달고 살고 물을 자주 마신다' },
  { key: 'door_mode', match: /도어\s*모드|탈출\s*슬라이드/,
    fact: '문을 닫은 뒤 승무원들이 서로 확인하는 "도어 모드" — 문 안에 비상 탈출 슬라이드가 들어 있어서, 출발 전에는 문을 열면 슬라이드가 펴지는 상태로 바꾸고 도착하면 다시 푼다' },
  // ── 승객 쪽 상식 — 커튼 뒤 소재를 다 쓴 뒤에
  { key: 'window_hole', match: /창문.{0,12}구멍|구멍.{0,12}창문/,
    fact: '비행기 창문 아래쪽에 뚫린 아주 작은 구멍 — 창이 여러 겹이고, 기압 차이를 조절하고 김이 서리지 않게 하는 숨구멍이다' },
  { key: 'window_shade', match: /창문\s*덮개|햇빛\s*가리개|창문\s*가리개/,
    fact: '이착륙 때 창문 덮개를 올려 달라고 하는 이유 — 밖 상황(불·연기)을 바로 보고, 비상시에 눈이 바깥 밝기에 미리 적응해 있게 하려는 것' },
  { key: 'food_taste', match: /토마토\s*주스|기내식.{0,20}(싱겁|간을)/,
    fact: '기내식이 싱겁게 느껴지는 이유 — 기내는 기압이 낮고 건조해서 단맛·짠맛을 덜 느낀다. 그래서 간을 세게 하고, 토마토주스가 유독 인기다' },
  { key: 'ashtray', match: /재떨이/,
    fact: '기내는 금연인데 화장실 문에 재떨이가 붙어 있는 이유 — 누가 몰래 피웠을 때 꽁초를 휴지통에 버리면 불이 날 수 있어서, 안전하게 끌 자리를 남겨 둔 것' },
  { key: 'round_window', match: /창문.{0,10}둥(근|글)|둥근.{0,10}창문/,
    fact: '비행기 창문 모서리가 둥근 이유 — 모서리가 각지면 그 자리에 힘이 몰려 금이 가기 쉽다. 둥글어야 힘이 고르게 퍼진다' },
  { key: 'door_in_flight', match: /문.{0,20}(안\s*열|못\s*열|열\s*수\s*없)/,
    fact: '비행 중에는 문을 열 수 없다 — 기내와 바깥의 기압 차이 때문에 문이 안쪽에서 꽉 눌려 있어서 사람 힘으로는 열리지 않는다' },
  { key: 'left_boarding', match: /왼쪽\s*문|왼쪽으로만/,
    fact: '비행기는 거의 항상 왼쪽 문으로 탄다 — 오른쪽은 기내식과 짐을 싣는 차들이 붙는 쪽이라 자리를 나눠 쓴다' },
  { key: 'life_vest', match: /구명\s*조끼/,
    fact: '구명조끼는 기내에서 부풀리지 않는다 — 안에서 부풀리면 물이 찼을 때 몸이 떠올라 출구로 나가기 어렵다. 문을 나서면서 당겨 부풀린다' },
  { key: 'oxygen_mask', match: /산소\s*마스크/,
    fact: '산소마스크를 아이보다 내가 먼저 쓰라고 하는 이유 — 산소가 모자라면 금방 정신이 흐려져서 남을 도울 수 없다. 그리고 마스크는 세게 당겨야 산소가 나오기 시작한다' },
  { key: 'seat_upright', match: /등받이|테이블\s*(을\s*)?(접|올)/,
    fact: '이착륙 때 등받이를 세우고 테이블을 접으라는 이유 — 비상시에 뒷사람과 옆 사람이 나갈 길을 막지 않게 하려는 것' },
  { key: 'armrest', match: /팔걸이/,
    fact: '통로 쪽 팔걸이도 올라간다 — 많은 기종에서 팔걸이 아래 안쪽에 작은 버튼이 숨어 있어서, 누르면 통로 쪽 팔걸이가 올라간다. 몸이 불편한 손님이 앉고 일어날 때 쓴다' },
  { key: 'pilot_meal', match: /기장.{0,20}(메뉴|식사|밥|기내식)/,
    fact: '기장과 부기장은 서로 다른 메뉴를 먹는다 — 같은 음식을 먹고 둘 다 탈이 나는 일을 막으려는 것' },
  { key: 'exit_row', match: /비상구\s*(좌석|자리|열)/,
    fact: '비상구 좌석에 앉으면 승무원이 따로 와서 안내하는 이유 — 비상시에 승무원을 도와 문을 열고 다른 손님이 나가는 걸 도와야 하는 자리라서, 그럴 수 있는 사람인지 확인한다' },
  { key: 'cabin_pressure', match: /기압.{0,30}(과자|봉지|먹먹|술)/,
    fact: '기내 기압은 땅보다 낮다 — 높은 산에 올라간 것과 비슷해서 과자 봉지가 빵빵해지고 귀가 먹먹하다. 술이 평소보다 빨리 오르는 느낌이 드는 것도 그래서다' },
  { key: 'belt_sign', match: /벨트\s*(사인|표시)|난기류|터뷸런스/,
    fact: '벨트 표시가 꺼져도 앉아 있을 때는 벨트를 매고 있으라는 이유 — 예고 없이 갑자기 흔들리는 일이 있어서다. 심하게 흔들릴 때는 승무원도 하던 일을 멈추고 앉는다' },
]

type Used = { post: number; key: string }

function usedLog(): Used[] {
  try {
    const parsed: unknown = JSON.parse(getSettings().cabin_series_log || '[]')
    return Array.isArray(parsed)
      ? parsed.filter((u): u is Used => typeof u === 'object' && u !== null && typeof (u as Used).post === 'number' && typeof (u as Used).key === 'string')
      : []
  } catch {
    return []
  }
}

/** 아직 안 쓴 소재 — 시리즈 기록에 없고, 올린(또는 올리려고 둔) 글 본문에도 같은 소재가 없는 것. 승무원 소재 차례가 먼저 써 버린 것도 걸러진다 */
export function unusedCabinTopics(): Topic[] {
  const used = new Set(usedLog().map((u) => u.key))
  // 쿠팡글은 뺀다 — "비행할 땐 기내가 건조해서" 처럼 지나가듯 한 말을 그 소재를 쓴 것으로 치지 않게
  const texts = (getDb().prepare(`SELECT text FROM posts WHERE type='post' AND status<>'rejected' AND text<>'' AND COALESCE(kind,'')<>'coupang'`)
    .all() as { text: string }[]).map((r) => r.text)
  return CABIN_TOPICS.filter((t) => !used.has(t.key) && !texts.some((text) => t.match.test(text)))
}

/** 오늘 기내 TMI 자리를 만들어야 하는지 — N일에 한 번. 최근 N-1일 안(오늘 포함)에 있으면 쉰다. 소재가 떨어지면 쉰다 */
export function cabinDue(everyDays: number, dayStart: number): boolean {
  if (!Number.isInteger(everyDays) || everyDays < 1) return false
  const since = new Date(dayStart - (everyDays - 1) * 86_400_000).toISOString()
  if (getDb().prepare(`SELECT 1 FROM posts WHERE type='post' AND kind='cabin' AND status<>'rejected'
    AND julianday(COALESCE(published_at, scheduled_at, created_at)) >= julianday(?) LIMIT 1`).get(since)) return false
  const left = unusedCabinTopics().length
  if (left === 0) {
    logWarn('scheduler', '기내 TMI 시리즈의 소재가 떨어져 오늘은 자리를 만들지 않았습니다. 소재를 보충해야 합니다.')
    return false
  }
  if (left <= 3) logWarn('scheduler', `기내 TMI 시리즈의 소재가 ${left}개 남았습니다. 보충할 때가 됐습니다.`)
  return true
}

/**
 * 이 글에 쓸 소재와 지시. 같은 글을 다시 생성하면 같은 소재를 쓴다 (다시 만들 때마다 소재를 하나씩 태우지 않게).
 * 소재가 없으면 null — 그때는 보통의 승무원 소재 글로 쓴다.
 */
export function cabinSeries(postId: number): { instruction: string; tag: string } | null {
  const log = usedLog()
  const mine = log.find((u) => u.post === postId)
  const topic = (mine && CABIN_TOPICS.find((t) => t.key === mine.key)) ?? unusedCabinTopics()[0]
  if (!topic) return null
  if (!mine) setSetting('cabin_series_log', JSON.stringify([{ post: postId, key: topic.key }, ...log].slice(0, 200)))
  return {
    tag: CABIN_TAG,
    instruction: [
      "이번 글은 '승무원만 아는 기내 TMI' 시리즈다. 손님은 잘 모르는 기내의 디테일 하나를 알려 준다.",
      `이번 소재: ${topic.fact}`,
      '- 첫 줄에서 바로 궁금하게 만든다 ("~하는 거 알아?", "~본 적 있어?" 처럼. 매번 같은 틀로 시작하지는 않는다). 그다음 그게 뭔지, 왜 그런지를 쉬운 말로 푼다.',
      '- 위에 적힌 사실 범위 안에서만 쓴다. 수치·규정·특정 항공사 내부 절차는 덧붙이지 않는다. 일하던 사람의 자리에서 말한다 ("비행할 때는", "일할 때는").',
      // 2026-11-22: "창가 손님이 금 간 거 아니냐고 물어본 적 있어" 를 지어냈고 "너 전직 아니지?" 댓글이 달렸다.
      // 손님이 물어봤다는 장면은 누구나 지어낼 수 있는 틀이라 오히려 티가 난다
      '- 손님·동료가 나오는 장면이나 대화를 지어내지 않는다 ("손님이 물어본 적 있어", "선배가 알려줬어" 같은 일화). ' +
        '쓸 수 있는 건 이 사실에 대한 내 반응이나 몸에 밴 습관 한 줄뿐이다. 지금의 고민과 비교해 끝내지 않는다.',
      '- 200자 안팎. 번호나 "TMI" 같은 제목은 붙이지 않는다.',
    ].join('\n'),
  }
}
