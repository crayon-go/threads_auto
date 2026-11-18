import { expect, it } from 'vitest'
import { REALISM_GUARD, withRealismGuard } from '../src/lib/media/refine'

it('always adds the realism rules, and names what looked fake when remaking from the original', () => {
  expect(withRealismGuard('구도를 조금 바꿔 주세요.')).toBe(`구도를 조금 바꿔 주세요.\n\n${REALISM_GUARD}`)
  const fix = withRealismGuard('구도를 조금 바꿔 주세요.', '오른쪽 벽 안내 스티커 글자가 뭉개져 있다')
  expect(fix).toContain('검사에서 지적된 부분 — 이번에는 반드시 피하세요:\n오른쪽 벽 안내 스티커 글자가 뭉개져 있다')
  expect(fix.startsWith('구도를 조금 바꿔 주세요.')).toBe(true)
})

it('removes text and emoji a person laid over the photo, but keeps text that belongs to things in the scene (2026-11-18)', () => {
  expect(REALISM_GUARD).toContain('사람이 사진 위에 나중에 얹은 글자와 이모지는 지우세요')
  expect(REALISM_GUARD).toContain('사진 속 사물에 원래 있는 글자(간판·스티커·명찰)는 위 규칙대로 그대로 둡니다')
})
