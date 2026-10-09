import { expect, it } from 'vitest'
import { chooseTopic, claimsPetOwnership, distinctTopics, dwellsOnPast, NOT_MINE_REASON, PET_OWNERSHIP_REASON, reviewDraft, stressesNotMine } from '../src/lib/services/content-quality'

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
  expect(reviewDraft('3kg 빠졌어.', [], '13kg 빠짐', { needsReview: false })).toContain('제공된 소재에서 확인되지 않은 몸 수치(체중·체지방·칼로리)가 있습니다.')
  expect(reviewDraft('13kg 빠졌어.', [], '13 kg 빠짐', { needsReview: false })).toEqual([])
  // 일상 숫자는 지어내도 된다
  expect(reviewDraft('오늘은 5km 뛰고 30분 걸었어.', [], '', { needsReview: false })).toEqual([])
})

it('requires a completed review and preserves trimming or advertising warnings', () => {
  expect(reviewDraft('확인할 초안', [], '', {}).length).toBeGreaterThan(0)
  expect(reviewDraft('팔로우해주세요!', [], '', { needsReview: false, trimmed: true })).toHaveLength(2)
})

it('allows a distinct observation without requiring a fabricated event or a question', () => {
  expect(reviewDraft('창가 자리는 밝아서 좋지만 화면에 빛이 비치는 건 좀 아쉬워.', ['운동화를 고르는 이야기'], '', { needsReview: false, reviewReason: '' })).toEqual([])
})

it('flags owner phrasing about animals but not animals seen elsewhere', () => {
  for (const text of ['우리 강아지 오늘 미용했어', '울집 냥이가 창가에 누워 있음', '내 고양이 자는 얼굴', '강아지 키운 지 3년',
    '아침에 산책시키고 왔어', '고양이 집사 3년 차']) {
    expect(reviewDraft(text, [], '3년', { needsReview: false }), text).toContain(PET_OWNERSHIP_REASON)
  }
  for (const text of ['카페 고양이가 의자를 차지했다', '지나가다 본 강아지가 너무 귀여웠어', '친구네 강아지 산책 따라감',
    '우리 동네 고양이들은 사람을 안 피함', '제 강아지는 아니고 카페 강아지예요', '랜선집사로 만족 중', '강아지 키우고 싶다']) {
    expect(claimsPetOwnership(text), text).toBe(false)
  }
})

it('flags drafts that go out of their way to say the animal is someone else\'s', () => {
  for (const text of ['남의 강아지라 멀리서 구경만', '남의 집 고양이인데 너무 귀여움', '다른 사람 강아지지만 반가웠어', '남네 댕댕이']) {
    expect(reviewDraft(text, [], '', { needsReview: false }), text).toContain(NOT_MINE_REASON)
  }
  for (const text of ['지나가던 강아지가 너무 귀여웠어', '카페 고양이가 의자를 차지했다', '제 강아지는 아니고 카페 강아지예요', '남의 말 신경 안 쓰기']) {
    expect(stressesNotMine(text), text).toBe(false)
  }
})

it('gives each topic in a batch a different interest, least used first, and frees the rest when interests run out', () => {
  const interests = '- 아침 루틴:\n설명\n- 러닝:\n설명\n- 카페:\n설명'
  const recent = ['아침 루틴 완료', '러닝 하고 왔음', '아침 루틴 또']
  let n = 0
  const topics = distinctTopics(interests, recent, 5, () => (n++ % 10) / 10)
  expect(topics.slice(0, 3)).toEqual(['카페', '러닝', '아침 루틴'])
  expect(topics.slice(3)).toEqual([null, null])
})

it('notices when recent posts keep going back to the flight attendant days', () => {
  expect(dwellsOnPast(['승무원 시절 사진', '오늘 러닝', '퇴사하고 처음'])).toBe(true)
  expect(dwellsOnPast(['승무원 시절 사진', '오늘 러닝', '크루아상 맛집'])).toBe(false)
  // 오래전 글은 세지 않는다
  expect(dwellsOnPast([...Array(8).fill('러닝'), '승무원', '퇴사'])).toBe(false)
})
