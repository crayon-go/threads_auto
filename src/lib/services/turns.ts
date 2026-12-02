/**
 * 'N개 중 M개' 를 차례로 (2026-11-28 사용자: "확률은 이제 필요 없지 않아?" — 확률로 정하면 몇 번씩 연달아 빠졌다).
 *
 * 최근 결정 기록(최근 것부터)을 보고 이번에 할 차례인지 정한다. 이번 결정을 넣은 최근 j개(j = 1..N) 모두에서
 * 한 수가 ceil(j·M/N) 를 넘지 않을 때만 한다 — 'N일에 M개'(planner.ts nDayShare)와 같은 계산이다.
 * 그래서 2개 중 1개면 정확히 번갈아, 10개 중 3개면 절대 연달아 하지 않고, 오래 안 했어도 몰아서 메우지 않는다.
 * (2026-12-02: 처음엔 "최근 N-1개 중 M개 미만이면" 만 봐서, 기록이 0 이던 쿠팡 승무원 글이 세 번 연달아 나왔다)
 */
export type Turn = { take: number; of: number }

export function takeTurn(recent: boolean[], turn: Turn): boolean {
  const { take: m, of: n } = turn
  if (!(n >= 1) || !(m >= 1)) return false
  if (m >= n) return true
  let done = 0
  for (let j = 1; j <= n; j++) {
    if (j > 1 && recent[j - 2]) done++
    if (Math.ceil((j * m) / n) - done < 1) return false
  }
  return true
}
