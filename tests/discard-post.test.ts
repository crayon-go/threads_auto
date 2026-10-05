import { beforeEach, expect, it, vi } from 'vitest'
import { discardAction } from '../src/app/posts/actions'
import { createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { settleBackgroundWork } from '@/lib/services/background-work'
import { listDeletionRules, mergeSameMeaning } from '../src/lib/services/deletion-rules'
import { sameRule } from '../src/lib/deletion-rule-merge'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ claude: vi.fn(() => false), structured: vi.fn() }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: mocks.claude, generateStructured: mocks.structured, withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

beforeEach(() => {
  mocks.claude.mockReset().mockReturnValue(false)
  mocks.structured.mockReset()
})

function pending(text: string) {
  const r = createDraft({ text }, { forceStatus: 'pending' })
  if (!r.ok) throw new Error(r.error)
  return getPost(r.id)!
}
const rules = () => listDeletionRules().map(({ rule, count, example }) => ({ rule, count, example }))
const discard = (text: string, reason: string) => { const p = pending(text); return discardAction(p.id, reason, p.content_revision) }

it('deletes outright with no reason and leaves nothing behind', async () => {
  const p = pending('Unwanted draft')
  expect(await discardAction(p.id, '', p.content_revision)).toEqual({ ok: true, message: '삭제했습니다.' })
  expect(getPost(p.id)).toBeUndefined()
  expect(rules()).toEqual([])
})

it('keeps one line per reason no matter how many posts it deleted', async () => {
  const reason = '퇴사해서 회사 이야기는 쓰지 않는다'
  expect(await discard('회사 출근길에 커피', reason)).toMatchObject({ ok: true, message: expect.stringContaining('목록에 넣었습니다') })
  for (let i = 0; i < 5; i++) {
    expect(await discard(`회사 이야기 ${i}`, i % 2 ? `${reason}.` : `  퇴사해서  회사 이야기는 쓰지 않는다!`)).toMatchObject({ message: expect.stringContaining('합쳤습니다') })
  }
  expect(rules()).toEqual([{ rule: reason, count: 6, example: '회사 출근길에 커피' }])
  await discard('너무 긴 글', '너무 길다. 세 줄 안으로')
  expect(rules().map((r) => r.rule)).toEqual([reason, '너무 길다. 세 줄 안으로'])
})

it('asks the model whether a differently worded reason means the same thing, and merges it if so', async () => {
  mocks.claude.mockReturnValue(true)
  mocks.structured.mockResolvedValue({ same_as: null })
  await discard('회사 이야기', '회사 얘기 금지')
  await settleBackgroundWork()
  const [first] = listDeletionRules()
  mocks.structured.mockResolvedValue({ same_as: first.id })
  await discard('직장 이야기', '직장 다니는 얘기는 안 됨')
  await settleBackgroundWork()
  // 뒤에서 도는 비교가 끝날 때까지 — inBackground 는 요청 밖에서 바로 띄운다
  await vi.waitFor(() => expect(rules()).toEqual([{ rule: '회사 얘기 금지', count: 2, example: '회사 이야기' }]))
  const prompt = mocks.structured.mock.calls.at(-1)![0] as string
  expect(prompt).toContain('직장 다니는 얘기는 안 됨')
  expect(prompt).toContain('회사 얘기 금지')
})

it('keeps a reason on its own when the model says it is different or fails', async () => {
  db.prepare("INSERT INTO deletion_rules(rule) VALUES ('회사 얘기 금지'), ('너무 길다')").run()
  const [, second] = listDeletionRules()
  mocks.claude.mockReturnValue(true)
  mocks.structured.mockRejectedValueOnce(new Error('overloaded'))
  await mergeSameMeaning(second.id)
  mocks.structured.mockResolvedValueOnce({ same_as: 999 })
  await mergeSameMeaning(second.id)
  expect(listDeletionRules()).toHaveLength(2)
})

it('refuses a changed draft and keeps reply drafts on the 거절 path', async () => {
  const p = pending('Changed draft')
  expect(await discardAction(p.id, 'x', p.content_revision + 1)).toMatchObject({ ok: false })
  expect(getPost(p.id)).toBeDefined()
  const reply = createDraft({ type: 'reply', text: 'Answer', reply_to_threads_id: 'c1' }, { forceStatus: 'pending' })
  if (!reply.ok) throw new Error(reply.error)
  expect(await discardAction(reply.id, '', 0)).toMatchObject({ ok: false, message: expect.stringContaining('거절') })
  expect(rules()).toEqual([])
})

it('treats spacing and punctuation differences as the same reason but not different points', () => {
  expect(sameRule('너무 길다', '너무  길다!')).toBe(true)
  expect(sameRule('퇴사해서 회사 이야기는 쓰지 않는다', '퇴사해서 회사 이야기는 쓰지 않는다. 출근 얘기도')).toBe(true)
  expect(sameRule('너무 길다', '너무 짧다')).toBe(false)
  expect(sameRule('회사 얘기 금지', '다이어트 수치 자랑 금지')).toBe(false)
})
