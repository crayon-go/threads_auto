import { expect, it } from 'vitest'
import { REALISM_GUARD, withRealismGuard } from '../src/lib/media/refine'

it('always adds the realism rules, and names what looked fake when remaking from the original', () => {
  expect(withRealismGuard('구도를 조금 바꿔 주세요.')).toBe(`구도를 조금 바꿔 주세요.\n\n${REALISM_GUARD}`)
  const fix = withRealismGuard('구도를 조금 바꿔 주세요.', '오른쪽 벽 안내 스티커 글자가 뭉개져 있다')
  expect(fix).toContain('검사에서 지적된 부분 — 이번에는 반드시 피하세요:\n오른쪽 벽 안내 스티커 글자가 뭉개져 있다')
  expect(fix.startsWith('구도를 조금 바꿔 주세요.')).toBe(true)
})
