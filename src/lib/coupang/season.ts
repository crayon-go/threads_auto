/**
 * 지금 한국 사람들이 무엇을 사는 시기인지 — 쿠팡 검색어를 고를 때 AI 에게 준다 (2026-11-08 사용자: "날씨, 시간대, 계절, 김장철").
 * 날짜 범위는 매년 비슷한 생활 흐름이다. 음력 명절과 수능처럼 해마다 바뀌는 날은 표로 둔다.
 */

type Range = { from: [number, number]; to: [number, number]; note: string }

const YEARLY: Range[] = [
  { from: [1, 1], to: [1, 15], note: '새해 — 다짐, 홈트, 다이어리, 정리 정돈' },
  { from: [12, 1], to: [2, 28], note: '한겨울 — 한파, 난방비, 실내 건조, 정전기, 손발 시림' },
  { from: [2, 1], to: [2, 14], note: '발렌타인데이 선물' },
  { from: [2, 10], to: [3, 10], note: '새 학기·신입생·이사철 준비' },
  { from: [3, 1], to: [3, 14], note: '화이트데이 선물' },
  { from: [3, 1], to: [5, 31], note: '봄 — 미세먼지와 황사, 환절기, 봄맞이 대청소, 나들이' },
  { from: [4, 20], to: [5, 15], note: '가정의 달 — 어린이날(5/5), 어버이날(5/8), 스승의 날(5/15) 선물' },
  { from: [6, 15], to: [7, 31], note: '장마 — 습기, 빨래 건조, 제습, 우산, 곰팡이' },
  { from: [6, 1], to: [8, 31], note: '여름 — 더위, 냉방, 모기, 자외선, 휴가 준비' },
  { from: [7, 15], to: [8, 20], note: '휴가철 — 여행 짐 싸기, 물놀이, 캠핑' },
  { from: [9, 1], to: [10, 31], note: '가을 — 환절기, 나들이, 러닝하기 좋은 날씨, 일교차' },
  { from: [10, 20], to: [10, 31], note: '할로윈' },
  { from: [11, 1], to: [11, 11], note: '빼빼로데이(11/11)' },
  { from: [11, 1], to: [11, 30], note: '초겨울 — 첫 추위, 건조, 겨울옷 꺼내기, 난방 준비' },
  { from: [11, 5], to: [12, 10], note: '김장철 — 김장 도구, 고무장갑, 김치통, 보관 용기' },
  { from: [11, 20], to: [11, 30], note: '블랙프라이데이 할인 시즌' },
  { from: [12, 1], to: [12, 25], note: '크리스마스·연말 — 선물, 파티, 송년회, 연말 정리' },
  // 2026-12-03 적극 전략 ④ — 연말 모임룩과 겨울방학 여행. 패션·뷰티·여행 짐이 잘 팔리는 때
  { from: [12, 1], to: [12, 31], note: '연말 모임·송년회 — 모임룩·파티룩(니트 원피스, 슬림 니트, 액세서리), 메이크업, 선물 교환' },
  { from: [12, 10], to: [2, 20], note: '겨울방학·연말연시 여행 — 해외여행 짐, 여행 파우치, 기내 필수템, 따뜻한 여행 코디' },
  { from: [12, 20], to: [12, 31], note: '새해 맞이 — 다이어리, 플래너, 새해 다짐 준비' },
]

/** 해마다 날짜가 바뀌는 날 — [시작, 끝, 설명] (KST 날짜) */
const DATED: [string, string, string][] = [
  ['2026-11-01', '2026-11-19', '수능(11/19) — 수험생 선물·응원, 수능 끝난 뒤 쇼핑'],
  ['2027-01-15', '2027-02-08', '설 연휴(2/6~2/8) — 선물 세트, 귀성길, 명절 음식'],
  ['2027-08-25', '2027-09-16', '추석 연휴(9/14~9/16) — 선물 세트, 귀성길, 명절 음식'],
  ['2027-10-25', '2027-11-18', '수능(11/18) — 수험생 선물·응원'],
  ['2028-01-05', '2028-01-28', '설 연휴(1/26~1/28) — 선물 세트, 귀성길, 명절 음식'],
  ['2028-09-10', '2028-10-04', '추석 연휴(10/2~10/4) — 선물 세트, 귀성길, 명절 음식'],
]

const md = (m: number, d: number) => m * 100 + d

function inRange(r: Range, m: number, d: number): boolean {
  const now = md(m, d)
  const from = md(...r.from)
  const to = md(...r.to)
  return from <= to ? now >= from && now <= to : now >= from || now <= to
}

export function seasonalNotes(dayKey: string): string[] {
  const [, m, d] = dayKey.split('-').map(Number)
  const yearly = YEARLY.filter((r) => inRange(r, m, d)).map((r) => r.note)
  const dated = DATED.filter(([from, to]) => dayKey >= from && dayKey <= to).map(([, , note]) => note)
  return [...dated, ...yearly]
}

/** 글이 올라갈 시간대에 사람들이 하고 있을 일 — 글의 첫 상황을 잡는 데 쓴다 */
export function timeOfDayNote(minuteOfDay: number, weekend: boolean): string {
  const hour = Math.floor(minuteOfDay / 60)
  if (hour < 10) return weekend ? '주말 아침 — 늦잠 자고 느긋하게 폰 보는 시간' : '아침 출근·등교길 — 짧게 훑어보는 시간'
  if (hour < 14) return weekend ? '주말 낮 — 외출 준비나 집안일 하는 시간' : '점심시간 — 밥 먹으며 폰 보는 시간'
  if (hour < 18) return weekend ? '주말 오후 — 나들이·카페 시간' : '오후 업무 중 — 잠깐 쉬는 시간'
  if (hour < 21) return '퇴근 뒤 저녁 — 저녁 먹고 쉬는 시간'
  return '밤 — 씻고 누워서 폰 보며 내일 필요한 것, 장바구니를 채우는 시간'
}
