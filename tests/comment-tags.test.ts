import { expect, it } from 'vitest'
import { isSharari, threadsProfileUrl } from '../src/lib/comment-tags'

it('recognises 스하리-style greetings', () => {
  for (const text of ['스하리 완료요!', '스하리 하고 갑니다', '반하리 부탁드려요', '맞팔해요', '선팔하고 가요', '맞하리 ㄱㄱ', '스 하 리']) {
    expect(isSharari(text), text).toBe(true)
  }
  for (const text of ['스스로 하려고요', '하리보 좋아함', '반가워요', null, '']) expect(isSharari(text), String(text)).toBe(false)
})

it('builds a profile link only for a plain Threads username', () => {
  expect(threadsProfileUrl('agoodday_seoul')).toBe('https://www.threads.com/@agoodday_seoul')
  for (const bad of [null, '', 'a/b', '../x', 'x'.repeat(31)]) expect(threadsProfileUrl(bad), String(bad)).toBeNull()
})

it('treats twisted spellings as sharari, and flags them so my replies never echo them (2026-11-19)', async () => {
  const { hasSharariVariant, isSharari } = await import('../src/lib/comment-tags')
  for (const t of ['스와리 하고 갑니다', '슽하링 했어요~', '스하뤼 완료', 'Su하ri 🙌', '하뤼 하고 가요']) {
    expect(isSharari(t), t).toBe(true)
    expect(hasSharariVariant(t), t).toBe(true)
  }
  expect(hasSharariVariant('스하리 고마워!')).toBe(false)
  expect(hasSharariVariant('하루 종일 바빴어')).toBe(false)
})
