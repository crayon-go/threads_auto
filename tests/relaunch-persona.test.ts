import { expect, it } from 'vitest'
import { usesBanmal } from '../src/lib/services/content-quality'
import { freshScene } from '../src/lib/services/media-freshness'
import { babyAgeLine } from '../src/lib/services/persona'
import { cautionRule } from '../src/lib/services/reply-monitor'

// 2026-12-13 대개편 — 승무원 퇴사자에서 생후 50일 딸을 둔 IT 직장인 아빠로

it('counts the daughter\'s age from the birthday in the bio, the birth day being day 1', () => {
  const bio = '- 딸 생일: 2026-10-24 (첫째)'
  expect(babyAgeLine(bio, new Date('2026-12-12T15:30:00Z'))).toBe('딸 나이: 오늘 기준 생후 51일')
  expect(babyAgeLine(bio, new Date('2026-10-24T03:00:00Z'))).toBe('딸 나이: 오늘 기준 생후 1일')
  expect(babyAgeLine(bio, new Date('2026-10-01T03:00:00Z'))).toBeNull()
  expect(babyAgeLine('딸 하나', new Date())).toBeNull()
})

it('sends 반말 replies to review and lets 해요체 through', () => {
  for (const text of ['저도 그랬어ㅋㅋ', '축하해!', '고마워', '맞아요. 근데 진짜 귀엽더라', '이거 진짜 좋음']) expect(usesBanmal(text), text).toBe(true)
  for (const text of ['고마워요!', '감사합니다 🙏', '헉!', '우리 딸도 그래요ㅎㅎ 새벽엔 진짜 힘들죠', '50일 축하드려요🥹', '혹시 몇 개월이세요?', '아빠 최고']) {
    expect(usesBanmal(text), text).toBe(false)
  }
})

it('auto-picks only scene photos uploaded after the persona change', () => {
  const since = '2026-12-13T09:00:00Z'
  expect(freshScene({ subject: 'scene', created_at: '2026-12-13T10:00:00Z' }, since)).toBe(true)
  expect(freshScene({ subject: 'scene', created_at: '2026-12-01T10:00:00Z' }, since)).toBe(false)
  expect(freshScene({ subject: 'person', created_at: '2026-12-13T10:00:00Z' }, since)).toBe(false)
  // 바꾼 시각이 없으면 예전처럼 거르지 않는다
  expect(freshScene({ subject: null, created_at: '2020-01-01T00:00:00Z' }, '')).toBe(true)
})

it('flags account-change and bot suspicion as caution, not everyday talk', () => {
  for (const text of ['계정 바뀌었네', '주인 바뀐 듯?', '전엔 승무원 계정 아니었음?', '봇이네', 'gpt 같은데', '이거 AI가 쓴 답글이죠',
    '자동 답글이네ㅋㅋ', '광고 계정이었네', '쿠팡 업자', '아이디 바꾸셨네요', '계정 샀어요?']) {
    expect(cautionRule(text), text).not.toBeNull()
  }
  for (const text of ['링크 어디있어요?', '쿠팡에서 샀어요', '저희 애도 50일이에요', '애 안고 있으면 사람 팔이 남아나질 않죠']) {
    expect(cautionRule(text), text).toBeNull()
  }
})
