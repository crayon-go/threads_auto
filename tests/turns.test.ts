import { describe, expect, it } from 'vitest'
import { takeTurn, type Turn } from '../src/lib/services/turns'

/** 기록을 쌓아 가며 n 번 결정한다 (최근 것부터 기록) */
function run(turn: Turn, n: number, history: boolean[] = []): boolean[] {
  const recent = [...history]
  const out: boolean[] = []
  for (let i = 0; i < n; i++) {
    const yes = takeTurn(recent, turn)
    out.push(yes)
    recent.unshift(yes)
  }
  return out
}

describe("'M of N' turns instead of chance (2026-11-28)", () => {
  it('alternates exactly for 1 of 2', () => {
    expect(run({ take: 1, of: 2 }, 6)).toEqual([false, true, false, true, false, true])
    // 최근에 했으면 이번엔 쉬고, 안 했으면 이번에 한다
    expect(takeTurn([true], { take: 1, of: 2 })).toBe(false)
    expect(takeTurn([false, false, false], { take: 1, of: 2 })).toBe(true)
  })

  it('keeps the ratio over time and never does it twice in a row for 2 of 5 and 3 of 10', () => {
    for (const turn of [{ take: 2, of: 5 }, { take: 3, of: 10 }]) {
      const seq = run(turn, 100)
      expect(seq.filter(Boolean).length).toBe((100 * turn.take) / turn.of)
      expect(seq.some((yes, i) => yes && seq[i + 1])).toBe(false)
    }
  })

  it('does not catch up a long gap all at once', () => {
    // 오래 안 했어도 2개 중 1개는 다음 하나만
    expect(run({ take: 1, of: 2 }, 3, [false, false, false, false])).toEqual([true, false, true])
  })

  it('handles always and never', () => {
    expect(run({ take: 3, of: 3 }, 3)).toEqual([true, true, true])
    expect(run({ take: 0, of: 3 }, 3)).toEqual([false, false, false])
  })
})
