/**
 * 쿠팡글을 올릴 시간 — 사람들이 폰을 오래 보고 쇼핑 링크를 누를 만한 때 (2026-11-08 사용자 결정:
 * "2·4번째 고정이 아니라 많이 볼 시간에 적절하게, 연속도 괜찮다").
 *
 * 한국 모바일 쇼핑은 밤 9~11시가 가장 붐비고, 퇴근 뒤 저녁과 점심시간이 그다음이다. 주말은 낮이 길게 이어진다.
 * 가중치가 큰 창부터 하나씩 채우고, 남으면 큰 창에 하나 더 넣는다 (같은 창에 둘 = 연속 게시도 된다).
 */
export type PeakWindow = { start: number; end: number; weight: number; label: string }

const h = (hour: number, minute = 0) => hour * 60 + minute

const WEEKDAY: PeakWindow[] = [
  { start: h(21), end: h(22, 40), weight: 1, label: '밤 9~11시 — 하루 중 쇼핑 클릭이 가장 많은 때' },
  { start: h(19, 30), end: h(21), weight: 0.8, label: '퇴근 뒤 저녁 — 쉬면서 폰 보는 시간' },
  { start: h(12), end: h(13), weight: 0.7, label: '점심시간 — 짧게 둘러보는 시간' },
  { start: h(7, 40), end: h(8, 40), weight: 0.4, label: '출근길' },
]

const WEEKEND: PeakWindow[] = [
  { start: h(20, 30), end: h(22, 40), weight: 1, label: '주말 밤 — 다음 주 필요한 것 장바구니에 담는 때' },
  { start: h(10, 30), end: h(12), weight: 0.75, label: '주말 늦은 아침 — 느긋하게 폰 보는 시간' },
  { start: h(14), end: h(16), weight: 0.6, label: '주말 오후' },
]

export function peakWindows(weekend: boolean): PeakWindow[] {
  return weekend ? WEEKEND : WEEKDAY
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
  earliest: number
  latest: number
  fits: (minute: number, chosen: number[]) => boolean
  random?: () => number
}): number[] {
  const random = opts.random ?? Math.random
  const windows = peakWindows(opts.weekend)
    .map((w) => ({ ...w, start: Math.max(w.start, opts.earliest), end: Math.min(w.end, opts.latest + 1) }))
    .filter((w) => w.end > w.start)
  const chosen: number[] = []
  // 첫 바퀴는 창마다 하나, 둘째 바퀴는 큰 창에 하나 더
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
