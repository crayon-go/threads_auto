import { expect, it } from 'vitest'
import { chooseTopic, reviewDraft } from '../src/lib/services/content-quality'

it('prefers a less used interest without inventing an unrelated topic', () => {
  expect(chooseTopic('- 카페:\n카페 설명\n- 러닝:\n러닝 설명', ['카페 창가 자리 이야기'], () => 0)).toBe('러닝')
  expect(chooseTopic('', [], () => 0)).toBeNull()
})

it('flags exact and lightly rewritten duplicates', () => {
  const previous = '카페에서 자리를 고를 때는 콘센트보다 의자가 편한지 먼저 보게 돼. 오래 앉을 곳이면 커피 맛만큼 중요한 것 같아.'
  expect(reviewDraft(previous.replace('먼저', '우선'), [previous], '', { needsReview: false })).toContain('최근 글과 내용·표현이 너무 비슷합니다.')
  expect(reviewDraft('그냥 이게 좋아.', ['그냥 이게 좋아!'], '', { needsReview: false }).length).toBeGreaterThan(0)
})

it('flags repeated openings even when the rest is different', () => {
  expect(reviewDraft('카페를 고를 때마다 생각하는 건. 창가보다는 의자야.',
    ['카페를 고를 때마다 생각하는 건. 사람이 많은지야.'], '', { needsReview: false })).toContain('최근 글과 도입부 또는 마무리가 반복됩니다.')
})

it('does not accept an unsupported number just because it is a suffix of a known number', () => {
  expect(reviewDraft('3km를 걸었어.', [], '오늘 13km 걸음', { needsReview: false })).toContain('제공된 소재에서 확인되지 않은 수치가 있습니다.')
  expect(reviewDraft('13km를 걸었어.', [], '오늘 13 km 걸음', { needsReview: false })).toEqual([])
})

it('requires a completed review and preserves trimming or advertising warnings', () => {
  expect(reviewDraft('확인할 초안', [], '', {}).length).toBeGreaterThan(0)
  expect(reviewDraft('팔로우해주세요!', [], '', { needsReview: false, trimmed: true })).toHaveLength(2)
})

it('allows a distinct observation without requiring a fabricated event or a question', () => {
  expect(reviewDraft('창가 자리는 밝아서 좋지만 화면에 빛이 비치는 건 좀 아쉬워.', ['운동화를 고르는 이야기'], '', { needsReview: false, reviewReason: '' })).toEqual([])
})
