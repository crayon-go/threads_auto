import { expect, it } from 'vitest'
import { isFollowGreeting, threadsProfileUrl } from '../src/lib/comment-tags'

it('recognises follow greetings', () => {
  for (const text of ['스하리 완료요!', '스하리 하고 갑니다', '반하리 부탁드려요', '맞팔해요', '선팔하고 가요', '맞하리 ㄱㄱ', '스 하 리']) {
    expect(isFollowGreeting(text), text).toBe(true)
  }
  for (const text of ['스스로 하려고요', '하리보 좋아함', '반가워요', null, '']) expect(isFollowGreeting(text), String(text)).toBe(false)
})

it('builds a profile link only for a plain Threads username', () => {
  expect(threadsProfileUrl('agoodday_seoul')).toBe('https://www.threads.com/@agoodday_seoul')
  for (const bad of [null, '', 'a/b', '../x', 'x'.repeat(31)]) expect(threadsProfileUrl(bad), String(bad)).toBeNull()
})
