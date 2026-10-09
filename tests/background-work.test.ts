import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { REPLY_GAP_MS, backgroundStatus, cancelPublish, cancelQueuedDrafts, drainPublishes, publishEtas, replyGapUntil, requestDrafts, requestPublish, requestRegenerate, resumeBackgroundWork, settleBackgroundWork } from '../src/lib/services/background-work'
import { getReply } from '../src/lib/services/reply-monitor'
import { beginGeneration, endGeneration } from '../src/lib/services/post-safety'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ publish: vi.fn(), draft: vi.fn(), regenerate: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ regeneratePost: mocks.regenerate }))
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
  // 답글 사이 쉬는 시간은 따로 시험한다 — 여기서는 쉬는 시간을 지우고 다음 차례를 바로 깨운다
  for (let i = 0; i < 3; i++) {
    held.shift()!.done(undefined); await tick(); await tick()
    db.prepare('DELETE FROM work_state').run(); await settleBackgroundWork(); void drainPublishes(); await tick()
  }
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

describe('pacing replies like a person', () => {
  beforeEach(() => {
    mocks.publish.mockReset().mockImplementation(async (id: number) => {
      db.prepare("UPDATE posts SET status='published' WHERE id=?").run(id)
      return { ok: true }
    })
  })

  it('waits 3 to 5 minutes after each reply before the next one, and says when', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map(approved)
    for (const p of [a, b, c]) requestPublish(p.id, p.content_revision)
    await settleBackgroundWork()
    expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id])
    const gap = replyGapUntil() - Date.now()
    expect(gap).toBeGreaterThan(REPLY_GAP_MS[0] - 2_000)
    expect(gap).toBeLessThanOrEqual(REPLY_GAP_MS[1])
    const etas = publishEtas()
    expect(etas.get(b.id)).toMatchObject({ exact: true, started: false })
    expect(Math.abs(Date.parse(etas.get(b.id)!.at!) - replyGapUntil())).toBeLessThan(1_000)
    // 그 뒤는 예상 — 앞 답글 게시 + 평균 쉬는 시간만큼 늦다
    expect(etas.get(b.id)).toMatchObject({ ahead: 0 })
    expect(etas.get(c.id)).toMatchObject({ exact: false, ahead: 1 })
    expect(Date.parse(etas.get(c.id)!.at!) - Date.parse(etas.get(b.id)!.at!)).toBeGreaterThan(REPLY_GAP_MS[0])
    // 쉬는 시간이 끝나면 다음 것만 올린다
    db.prepare("UPDATE work_state SET value=? WHERE key='reply_gap_until'").run(new Date(Date.now() - 1).toISOString())
    await drainPublishes()
    expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id, b.id])
  })

  it('does not rest after a failed reply, since nothing went out', async () => {
    const [a, b] = ['a', 'b'].map(approved)
    mocks.publish.mockReset().mockResolvedValueOnce({ ok: false, error: 'Synthetic failure' }).mockResolvedValueOnce({ ok: true })
    requestPublish(a.id, a.content_revision)
    requestPublish(b.id, b.content_revision)
    await settleBackgroundWork()
    expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id, b.id])
  })

  it('lets a person cancel the waiting, the middle or the last reply, but not one being sent', async () => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(approved)
    for (const p of [a, b, c, d]) requestPublish(p.id, p.content_revision)
    await settleBackgroundWork() // a 는 올라갔고 b 가 쉬는 중이다
    expect(cancelPublish(b.id)).toMatchObject({ ok: true })
    expect(cancelPublish(d.id)).toMatchObject({ ok: true })
    expect(getPost(b.id)).toMatchObject({ status: 'pending', publish_requested_at: null, content_revision: b.content_revision + 1 })
    expect(backgroundStatus().publishOrder).toEqual([c.id])
    expect(cancelPublish(b.id)).toMatchObject({ ok: false })
    db.prepare("UPDATE posts SET publish_started_at='2026-01-15T12:00:00Z' WHERE id=?").run(c.id)
    expect(cancelPublish(c.id)).toMatchObject({ ok: false, message: expect.stringContaining('올리는 중') })
  })

  it('keeps the scheduler from publishing a queued post ahead of its turn', async () => {
    const { dueForPublish } = await vi.importActual<typeof import('../src/lib/services/publisher')>('../src/lib/services/publisher')
    const a = approved('a')
    const b = approved('b')
    db.prepare("UPDATE posts SET publish_requested_at='2026-01-15T12:00:00Z', publish_request_revision=content_revision WHERE id=?").run(a.id)
    expect(dueForPublish('2026-01-16T00:00:00Z').map((p) => p.id)).toEqual([b.id])
  })
})

describe('regenerate in the background', () => {
  const draft = () => {
    const r = createDraft({ text: 'Original' }, { forceStatus: 'pending' })
    if (!r.ok) throw new Error(r.error)
    return getPost(r.id)!
  }
  beforeEach(() => {
    // 실제 생성기처럼 — 첫 await 전에 생성 표시를 잡고, 끝나면 본문을 바꾸거나 표시만 푼다
    mocks.regenerate.mockReset().mockImplementation((id: number, opts: { expectedRevision: number }) => {
      const claim = beginGeneration(id, opts.expectedRevision)
      if (!claim.ok) return Promise.resolve({ ok: false, skipped: true, error: claim.error })
      return (async () => {
        const outcome = await hold(id) as { ok: boolean; error?: string }
        if (outcome.ok) db.prepare('UPDATE posts SET text=?, content_revision=content_revision+1, generation_token=NULL, generation_started_at=NULL WHERE id=?').run('Rewritten', id)
        else endGeneration(id, claim.token, claim.revision)
        return outcome
      })()
    })
  })

  it('returns as soon as the post is marked as generating, and the page keeps refreshing until it is done', async () => {
    const p = draft()
    expect(await requestRegenerate(p.id, { expectedRevision: p.content_revision })).toEqual({ ok: true })
    expect(getPost(p.id)?.generation_token).not.toBeNull()
    expect(backgroundStatus().generating).toBe(1)
    expect(await requestRegenerate(p.id, { expectedRevision: getPost(p.id)!.content_revision })).toMatchObject({ ok: false, error: expect.stringContaining('만드는 중') })
    held[0].done({ ok: true })
    await vi.waitFor(() => expect(getPost(p.id)?.text).toBe('Rewritten'))
    expect(backgroundStatus().generating).toBe(0)
  })

  it('leaves the failure on the post so the card can show it', async () => {
    const p = draft()
    await requestRegenerate(p.id, { expectedRevision: p.content_revision })
    held[0].done({ ok: false, error: 'Synthetic overload' })
    await vi.waitFor(() => expect(getPost(p.id)?.error).toBe('다시 생성하지 못했습니다: Synthetic overload'))
    expect(getPost(p.id)?.text).toBe('Original')
  })

  it('says why at once when it could not start', async () => {
    const p = draft()
    expect(await requestRegenerate(p.id, { expectedRevision: p.content_revision - 1 })).toMatchObject({ ok: false, error: expect.stringContaining('변경') })
    expect(getPost(p.id)?.generation_token).toBeNull()
  })
})
