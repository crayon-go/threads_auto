/**
 * 지금 한국 사람들이 무엇을 사는 시기인지 — 쿠팡 검색어를 고를 때 AI 에게 준다 (2026-11-08 사용자: "날씨, 시간대, 계절, 김장철").
 * 날짜 범위는 매년 비슷한 생활 흐름이다. 음력 명절과 수능처럼 해마다 바뀌는 날은 표로 둔다.
 */

type Range = { from: [number, number]; to: [number, number]; note: string }

const YEARLY: Range[] = [
  { from: [1, 1], to: [1, 15], note: '새해 — 다짐, 건강 식단, 아기 첫 새해' },
  { from: [12, 1], to: [2, 28], note: '한겨울 — 한파, 따뜻한 국물·전골, 아기 방 건조·보습' },
  { from: [2, 1], to: [2, 14], note: '발렌타인데이 선물' },
  { from: [2, 10], to: [3, 10], note: '새 학기·신입생·이사철 준비' },
  { from: [3, 1], to: [3, 14], note: '화이트데이 선물' },
  { from: [3, 1], to: [5, 31], note: '봄 — 미세먼지와 황사, 환절기, 제철 봄나물, 아기와 나들이' },
  { from: [4, 20], to: [5, 15], note: '가정의 달 — 어린이날(5/5), 어버이날(5/8), 스승의 날(5/15) 선물' },
  { from: [6, 15], to: [7, 31], note: '장마 — 집콕 간식, 배달 대신 밀키트, 아기 땀띠·습도' },
  { from: [6, 1], to: [8, 31], note: '여름 — 더위, 시원한 간식·음료, 냉면·콩국수, 아기 모기·자외선' },
  { from: [7, 15], to: [8, 20], note: '휴가철 — 캠핑 음식·안주, 아기 물놀이 준비' },
  { from: [9, 1], to: [10, 31], note: '가을 — 환절기, 나들이, 러닝하기 좋은 날씨, 일교차' },
  { from: [10, 20], to: [10, 31], note: '할로윈' },
  { from: [11, 1], to: [11, 11], note: '빼빼로데이(11/11)' },
  { from: [11, 1], to: [11, 30], note: '초겨울 — 첫 추위, 건조, 따뜻한 국물 요리, 아기 보습' },
  { from: [11, 5], to: [12, 10], note: '김장철 — 김장 김치, 수육·보쌈' },
  { from: [11, 20], to: [11, 30], note: '블랙프라이데이 할인 시즌' },
  { from: [12, 1], to: [12, 25], note: '크리스마스·연말 — 선물, 파티, 송년회, 연말 정리' },
  // 12/13 개편: 의류·생활용품은 고르지 않는다 — 시기도 육아·식품·안주·밀키트 쪽으로 준다
  { from: [12, 1], to: [12, 31], note: '연말 모임·송년회 — 홈파티 음식·안주, 밀키트, 케이크, 선물 교환' },
  { from: [12, 10], to: [2, 20], note: '겨울방학·연말연시 — 집에서 먹는 간식·밀키트, 아기와 가는 여행 준비물' },
  { from: [12, 20], to: [12, 31], note: '새해 맞이 — 떡국 재료, 새해 상차림' },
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
