/**
 * 쿠팡글을 올릴 시간 — 사람들이 폰을 오래 보고 쇼핑 링크를 누를 만한 때 (2026-11-08 사용자 결정:
 * "2·4번째 고정이 아니라 많이 볼 시간에 적절하게, 연속도 괜찮다").
 *
 * 2026-11-12 낮 쪽으로 옮겼다 (사용자: "너무 밤에 올라와서 조회수가 안 나온다, 낮에 비중을"). 처음엔 일반적인 모바일
 * 쇼핑 통계대로 밤 9~11시를 1순위로 뒀는데, 하루 1개면 늘 밤에만 올라갔다. 이 계정은 낮 글 조회수가 더 잘 나왔다
 * (11~2시 글 524~2403회, 밤 쿠팡글 34~204회).
 * 첫 글이 어느 창에 갈지는 가중치 비율로 뽑는다 — 평일 하루 1개면 대략 점심 40% · 오후 35% · 퇴근길 17% · 밤 8%.
 */
export type PeakWindow = { start: number; end: number; weight: number; label: string }

const h = (hour: number, minute = 0) => hour * 60 + minute

const WEEKDAY: PeakWindow[] = [
  { start: h(11, 30), end: h(13, 30), weight: 1, label: '점심시간 — 밥 먹으며 폰 보는 시간' },
  { start: h(14, 30), end: h(16, 30), weight: 0.8, label: '오후 쉬는 시간 — 회사·카페에서 잠깐 폰 보는 때' },
  { start: h(18), end: h(19, 30), weight: 0.4, label: '퇴근길 — 지하철에서 폰 보는 시간' },
  { start: h(21), end: h(22, 30), weight: 0.2, label: '밤 — 자기 전에 둘러보는 때' },
]

const WEEKEND: PeakWindow[] = [
  { start: h(10, 30), end: h(12, 30), weight: 1, label: '주말 늦은 아침 — 느긋하게 폰 보는 시간' },
  { start: h(14), end: h(16, 30), weight: 0.9, label: '주말 오후' },
  { start: h(19), end: h(21), weight: 0.3, label: '주말 저녁' },
]

export function peakWindows(weekend: boolean): PeakWindow[] {
  return weekend ? WEEKEND : WEEKDAY
}

/**
 * 스하리 프로젝트 글 시간 — 사용자 캡처의 반응 좋은 글이 "출근 완료", "점심시간 오기 전에 스하리 한 줄만",
 * "야간반 스치니들" 처럼 점심 전후와 저녁에 몰려 있다 (2026-11-10). 댓글로 인사가 몰리는 시간이라 답글도 바로 붙는다.
 */
export function shariWindows(weekend: boolean): PeakWindow[] {
  return weekend
    ? [
      { start: h(11), end: h(12, 30), weight: 1, label: '주말 늦은 아침 — 스하리 인사가 몰리는 때' },
      { start: h(20), end: h(22), weight: 0.9, label: '주말 밤' },
    ]
    : [
      { start: h(11, 30), end: h(12, 40), weight: 1, label: '점심 전후 — 스하리 인사가 몰리는 때' },
      { start: h(19, 30), end: h(21, 30), weight: 0.9, label: '퇴근 뒤 저녁' },
      { start: h(8, 10), end: h(9, 10), weight: 0.6, label: '출근길' },
    ]
}

/** 이 시각(그날 0시부터 분)이 어느 창에 드는지 — 화면에 '왜 이 시간' 을 보여 줄 때 쓴다 */
export function peakLabel(minuteOfDay: number, weekend: boolean): string | null {
  return peakWindows(weekend).find((w) => minuteOfDay >= w.start && minuteOfDay < w.end)?.label ?? null
}

/**
 * 쿠팡글 시각을 고른다.
 * @param fits 그 분에 놓아도 되는지 (게시 시간대·최소 간격·이미 잡힌 글) — 고른 것은 호출한 쪽이 taken 에 넣는다
 */
export function pickCoupangMinutes(opts: {
  count: number
  weekend: boolean
  /** 안 주면 쿠팡글 시간대 */
  windows?: PeakWindow[]
  earliest: number
  latest: number
  fits: (minute: number, chosen: number[]) => boolean
  random?: () => number
}): number[] {
  if (opts.count <= 0) return []
  const random = opts.random ?? Math.random
  // 창 순서를 가중치 비율로 뽑는다 (무게가 큰 창이 앞에 올 확률이 크다). random 이 늘 같으면 적힌 순서 그대로
  const windows = (opts.windows ?? peakWindows(opts.weekend))
    .map((w) => ({ ...w, start: Math.max(w.start, opts.earliest), end: Math.min(w.end, opts.latest + 1) }))
    .filter((w) => w.end > w.start)
    .map((w) => ({ w, key: Math.pow(random(), 1 / Math.max(w.weight, 0.01)) }))
    .sort((a, b) => b.key - a.key)
    .map((x) => x.w)
  const chosen: number[] = []
  // 첫 바퀴는 창마다 하나, 둘째 바퀴는 앞쪽 창에 하나 더
  for (let round = 0; round < 2 && chosen.length < opts.count; round++) {
    for (const w of windows) {
      if (chosen.length >= opts.count) break
      const span = w.end - w.start
      const offset = Math.floor(random() * span)
      for (let i = 0; i < span; i++) {
        const minute = w.start + ((offset + i) % span)
        if (opts.fits(minute, chosen)) { chosen.push(minute); break }
      }
    }
  }
  return chosen.sort((a, b) => a - b)
}

/**
 * 하루 첫 쿠팡글이 각 창에 갈 확률 (화면 표시용). 고정 씨앗으로 굴려 새로 읽을 때마다 숫자가 흔들리지 않게 한다.
 * @returns windows 와 같은 순서의 0~1 비율
 */
export function firstPickShare(windows: PeakWindow[], samples = 20_000): number[] {
  let seed = 12345
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648)
  const hits = windows.map(() => 0)
  for (let i = 0; i < samples; i++) {
    let best = 0
    let key = -1
    windows.forEach((w, j) => {
      const k = Math.pow(random(), 1 / Math.max(w.weight, 0.01))
      if (k > key) { key = k; best = j }
    })
    hits[best]++
  }
  return hits.map((n) => n / samples)
}
