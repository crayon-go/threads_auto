import { beforeEach, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { backgroundStatus, cancelQueuedDrafts, drainPublishes, requestDrafts, requestPublish, resumeBackgroundWork, settleBackgroundWork } from '../src/lib/services/background-work'
import { getReply } from '../src/lib/services/reply-monitor'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ publish: vi.fn(), draft: vi.fn() }))
vi.mock('@/lib/services/publisher', () => ({ publishPost: mocks.publish }))
vi.mock('@/lib/services/reply-monitor', async () => ({ ...(await import('../src/lib/services/reply-monitor')), draftRequestedReply: mocks.draft }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

/** 요청마다 직접 끝낼 수 있게 붙잡아 둔다 */
let held: { id: number; done: (r: unknown) => void }[] = []
const hold = (id: number) => new Promise((done) => held.push({ id, done }))
const tick = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  // 대기열은 실제 비동기로 돈다 — 공용 설정의 가짜 타이머로는 한 틱도 넘어가지 않는다
  vi.useRealTimers()
  held = []
  mocks.publish.mockReset().mockImplementation(async (id: number) => {
    await hold(id)
    db.prepare("UPDATE posts SET status='published' WHERE id=?").run(id)
    return { ok: true, mediaId: `m${id}`, permalink: null }
  })
  mocks.draft.mockReset().mockImplementation(async (id: number) => { await hold(id); return { ok: true, postId: 1, text: 'x', mocked: false } })
})

function approved(text: string) {
  const r = createDraft({ type: 'reply', text, reply_to_threads_id: `c-${text}` }, { forceStatus: 'approved' })
  if (!r.ok) throw new Error(r.error)
  return getPost(r.id)!
}
function comment(id: string) {
  return Number(db.prepare("INSERT INTO incoming_replies(threads_reply_id,text) VALUES (?, 'hi')").run(id).lastInsertRowid)
}

it('publishes queued posts one at a time, in the order they were requested', async () => {
  const [a, b, c] = ['a', 'b', 'c'].map(approved)
  expect(requestPublish(a.id, a.content_revision)).toEqual({ ahead: 0 })
  expect(requestPublish(b.id, b.content_revision)).toEqual({ ahead: 1 })
  expect(requestPublish(c.id, c.content_revision)).toEqual({ ahead: 2 })
  await tick()
  expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id])
  expect(backgroundStatus().publishOrder).toEqual([a.id, b.id, c.id])
  // 두 번째 일꾼이 떠도 순서를 건너뛰지 않는다
  void drainPublishes()
  await tick()
  expect(mocks.publish).toHaveBeenCalledTimes(1)
  for (let i = 0; i < 3; i++) { held.shift()!.done(undefined); await tick(); await tick() }
  await settleBackgroundWork()
  expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id, b.id, c.id])
  expect([a, b, c].map((p) => getPost(p.id))).toEqual([a, b, c].map(() => expect.objectContaining({ status: 'published', publish_requested_at: null, publish_error: null })))
})

it('does not publish a post that was edited while it waited, and says why', async () => {
  const a = approved('a')
  requestPublish(a.id, a.content_revision)
  db.prepare("UPDATE posts SET status='pending', content_revision=content_revision+1 WHERE id=?").run(a.id)
  await settleBackgroundWork()
  expect(mocks.publish).not.toHaveBeenCalled()
  expect(getPost(a.id)).toMatchObject({ publish_requested_at: null, publish_error: expect.stringContaining('바뀌어') })
})

it('records a failed publication on the post and moves on', async () => {
  const [a, b] = ['a', 'b'].map(approved)
  mocks.publish.mockReset().mockResolvedValueOnce({ ok: false, error: 'Synthetic rate limit' }).mockResolvedValueOnce({ ok: true })
  requestPublish(a.id, a.content_revision)
  requestPublish(b.id, b.content_revision)
  await settleBackgroundWork()
  expect(getPost(a.id)?.publish_error).toBe('Synthetic rate limit')
  expect(getPost(b.id)?.publish_error).toBeNull()
})

it('makes drafts two at a time, records each outcome, and counts the batch', async () => {
  const ids = ['1', '2', '3'].map(comment)
  mocks.draft.mockReset()
    .mockImplementationOnce(async (id: number) => { await hold(id); return { ok: true, postId: 9, text: 'x', mocked: false } })
    .mockImplementationOnce(async (id: number) => { await hold(id); return { ok: false, skipped: true, error: '대화가 끝났습니다.' } })
    .mockImplementationOnce(async (id: number) => { await hold(id); throw new Error('Synthetic overload') })
  expect(requestDrafts(ids, { bulk: true })).toEqual({ added: 3, ahead: 0 })
  expect(requestDrafts(ids)).toEqual({ added: 0, ahead: 3 })
  await tick()
  expect(mocks.draft).toHaveBeenCalledTimes(2)
  expect(backgroundStatus()).toMatchObject({ drafting: ids.slice(0, 2), draftOrder: [ids[2]], batch: { total: 3, done: 0 } })
  while (held.length) { held.shift()!.done(undefined); await tick(); await tick() }
  await settleBackgroundWork()
  expect(ids.map((id) => getReply(id)?.draft_outcome)).toEqual(['made', 'skipped', 'failed'])
  expect(getReply(ids[2])?.draft_error).toBe('Synthetic overload')
  expect(backgroundStatus()).toMatchObject({ drafting: [], draftOrder: [], batch: { total: 3, done: 3, made: 1, skipped: 1, failed: 1 } })
})

it('cancels requests that have not started and leaves running ones alone', async () => {
  const ids = ['1', '2', '3'].map(comment)
  requestDrafts(ids, { bulk: true })
  await tick()
  expect(cancelQueuedDrafts()).toBe(1)
  expect(getReply(ids[2])).toMatchObject({ draft_requested_at: null, draft_batch: null })
  while (held.length) { held.shift()!.done(undefined); await tick(); await tick() }
  await settleBackgroundWork()
  expect(mocks.draft).toHaveBeenCalledTimes(2)
  expect(backgroundStatus().batch).toMatchObject({ total: 2, done: 2 })
})

it('picks up requests left behind by a stopped server', async () => {
  const id = comment('1')
  db.prepare(`UPDATE incoming_replies SET draft_requested_at='2026-01-01T00:00:00Z', draft_started_at='2026-01-01T00:00:00Z' WHERE id=?`).run(id)
  const a = approved('a')
  db.prepare(`UPDATE posts SET publish_requested_at='2026-01-01T00:00:00Z', publish_request_revision=content_revision,
    publish_started_at='2026-01-01T00:00:00Z' WHERE id=?`).run(a.id)
  mocks.draft.mockReset().mockResolvedValue({ ok: true, postId: 1, text: 'x', mocked: false })
  mocks.publish.mockReset().mockResolvedValue({ ok: true })
  resumeBackgroundWork()
  await tick()
  await settleBackgroundWork()
  expect(mocks.draft).toHaveBeenCalledExactlyOnceWith(id)
  expect(mocks.publish).toHaveBeenCalledExactlyOnceWith(a.id, a.content_revision, { manual: true })
  expect(getReply(id)?.draft_outcome).toBe('made')
})
