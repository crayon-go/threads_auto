import { describe, expect, it } from 'vitest'
import { db } from './setup'

const { isShariComment, listShariPeople, markBanhari, shariTodoCount } = await import('@/lib/services/shari-comments')

let seq = 0
function comment(author: string | null, text: string, hoursAgo: number) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace('.000Z', '+0000')
  return Number(db.prepare(`INSERT INTO incoming_replies (threads_reply_id, author_username, text, timestamp)
    VALUES (?, ?, ?, ?)`).run(`shari-${++seq}`, author, text, at).lastInsertRowid)
}

describe('스하리 칸', () => {
  it.each(['스하리 완!', '스하으리💪', '반하리 부탁해~~', '스 하 리 하고 감', '뒷삭 없는 스하리'])('collects %s', (text) => {
    expect(isShariComment(text)).toBe(true)
  })
  it.each(['좋은 하루', '하리보 젤리 좋아해요', '어서 오세요', null])('leaves %s out', (text) => {
    expect(isShariComment(text)).toBe(false)
  })

  it('groups by person, puts the earliest visitor first, and moves people down once 반하리 is done', () => {
    const late = comment('late', '스하리 완!', 1)
    const early1 = comment('early', '스하리 간다', 10)
    const early2 = comment('early', '반하리 부탁해', 5)
    comment('plain', '좋은 글이에요', 3)
    comment('old', '스하리', 24 * 20)

    const people = listShariPeople()
    expect(people.map((p) => p.author)).toEqual(['early', 'late'])
    expect(people[0].comments.map((c) => c.id)).toEqual([early2, early1])
    expect(shariTodoCount()).toBe(2)

    expect(markBanhari([early1, early2], true).ok).toBe(true)
    expect(listShariPeople().map((p) => [p.author, p.doneAt !== null])).toEqual([['late', false], ['early', true]])

    // 같은 사람이 또 스하리를 하면 다시 할 일로 올라온다
    comment('early', '오늘도 스하리!', 0.5)
    expect(listShariPeople().find((p) => p.author === 'early')!.doneAt).toBeNull()

    expect(markBanhari([late], false).ok).toBe(true)
    expect(markBanhari([], true).ok).toBe(false)
  })
})
