/**
 * 'N개 중 M개' 를 차례로 (2026-11-28 사용자: "확률은 이제 필요 없지 않아?" — 확률로 정하면 몇 번씩 연달아 빠졌다).
 *
 * 최근 결정 기록(최근 것부터)을 보고 이번에 할 차례인지 정한다. 최근 N-1번 중 이미 한 수가 M 보다 적으면 한다.
 * 2개 중 1개면 정확히 번갈아, 5개 중 2개면 연달아 하지 않고 고르게 퍼진다. 기록이 짧을 때도 같은 비율을 따른다.
 * 지난 부족분을 몰아서 메우지 않는다 — 본 기록이 N-1 개를 넘지 않는다.
 */
export type Turn = { take: number; of: number }

export function takeTurn(recent: boolean[], turn: Turn): boolean {
  if (!(turn.of >= 1) || !(turn.take >= 1)) return false
  if (turn.take >= turn.of) return true
  const seen = recent.slice(0, turn.of - 1)
  const done = seen.filter(Boolean).length
  return done + 0.5 < (turn.take / turn.of) * (seen.length + 1)
}
