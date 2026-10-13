import { expect, it } from 'vitest'
import { needsCalculationReview } from '../src/lib/services/calculation-review'

it('reviews explicit calculations without treating every number or imagined situation as an error', () => {
  expect(needsCalculationReview('남은 횟수', ['나이에 두 번을 곱해봤다.'])).toBe(true)
  expect(needsCalculationReview('계산을 해봄', ['결과가 이상했다.'])).toBe(true)
  expect(needsCalculationReview('산수', ['2 × 3 = 6'])).toBe(true)
  expect(needsCalculationReview('시간 정지 상상', ['하루에 10초 시간을 멈출 수 있다면?'])).toBe(false)
  expect(needsCalculationReview('짧은 한마디', ['오후 3시에 산책했어.'])).toBe(false)
})
