import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { REPLY_GAP_MS, backgroundStatus, cancelPublish, cancelQueuedDrafts, drainPublishes, drainReplyDrafts, inBackground, publishEtas, replyGapUntil, requestDrafts, requestPublish, requestRegenerate, resumeBackgroundWork, settleBackgroundWork } from '../src/lib/services/background-work'
import { logWarn } from '@/lib/activity-log'
import { getReply } from '../src/lib/services/reply-monitor'
import { beginGeneration, endGeneration } from '../src/lib/services/post-safety'
import { db } from './setup'
import { setSettings } from '@/lib/settings'

const mocks = vi.hoisted(() => ({ publish: vi.fn(), draft: vi.fn(), regenerate: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ regeneratePost: mocks.regenerate }))
const realPublisher = vi.hoisted(() => ({ due: null as null | ((now: string, limit?: number) => unknown[]) }))
// The scheduler tests below need the real due-row query; posting itself stays mocked.
vi.mock('@/lib/services/publisher', () => ({ publishPost: mocks.publish, dueForPublish: (now: string, limit?: number) => realPublisher.due!(now, limit) }))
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

it('resumes queued publication and makes an interrupted draft again when no result was saved', async () => {
  // 서버를 껐다 켜도 이어서 (2026-11-10 사용자) — 만들다 끊긴 초안은 다시 대기열에 넣는다 (AI 호출이 한 번 더 들 수 있다)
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
  expect(getReply(id)).toMatchObject({ draft_requested_at: null, draft_started_at: null })
})

it('clears in-progress marks at once when the server has just started', async () => {
  const id = comment('fresh')
  // 방금(1분 전) 시작한 것도 — 서버가 막 켜졌으면 이 프로세스에서 도는 일이 없다
  db.prepare(`UPDATE incoming_replies SET draft_requested_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute'), draft_started_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute') WHERE id=?`).run(id)
  mocks.draft.mockReset().mockResolvedValue({ ok: true, postId: 1, text: 'x', mocked: false })
  resumeBackgroundWork()
  await tick()
  await settleBackgroundWork()
  expect(mocks.draft).not.toHaveBeenCalled()
  resumeBackgroundWork({ boot: true })
  await tick()
  await settleBackgroundWork()
  expect(mocks.draft).toHaveBeenCalledExactlyOnceWith(id)
})

it('contains detached task failures and records the interruption', async () => {
  inBackground(async () => { throw new Error('Synthetic detached failure') })
  await tick()
  expect(logWarn).toHaveBeenCalledWith('background', expect.any(String), { error: 'Synthetic detached failure' })
})

it('recovers a saved reply result without calling its generator again', async () => {
  const id = comment('saved')
  const p = approved('saved answer')
  db.prepare("UPDATE incoming_replies SET status='drafted',replied_post_id=?,draft_requested_at='2020-01-01T00:00:00Z',draft_started_at='2020-01-01T00:00:00Z' WHERE id=?").run(p.id,id)
  resumeBackgroundWork()
  await settleBackgroundWork()
  expect(mocks.draft).not.toHaveBeenCalled()
  expect(getReply(id)).toMatchObject({ draft_outcome: 'made', draft_error: null, draft_requested_at: null })
  expect(getPost(p.id)?.text).toBe('saved answer')
})

it('holds an interrupted publication for confirmation instead of dispatching it again', async () => {
  const p = approved('interrupted')
  db.prepare("UPDATE posts SET status='publishing',publish_requested_at='2020-01-01T00:00:00Z',publish_started_at='2020-01-01T00:00:00Z',publish_request_revision=content_revision WHERE id=?").run(p.id)
  resumeBackgroundWork()
  await settleBackgroundWork()
  expect(mocks.publish).not.toHaveBeenCalled()
  expect(getPost(p.id)).toMatchObject({ status: 'failed', publication_uncertain: 1, publish_requested_at: null })
})

it('shares the running worker lock across module reloads', async () => {
  const ids = ['reload-a','reload-b','reload-c'].map(comment)
  requestDrafts(ids.slice(0,2))
  await tick()
  vi.resetModules()
  const reloaded = await import('../src/lib/services/background-work')
  reloaded.requestDrafts([ids[2]])
  await tick()
  expect(mocks.draft).toHaveBeenCalledTimes(2)
  while (held.length) { held.shift()!.done(undefined); await tick(); await tick() }
  await reloaded.settleBackgroundWork()
  expect(mocks.draft).toHaveBeenCalledTimes(3)
})

it('retains the worker lock until all running drafts settle after a storage failure', async () => {
  const ids = ['1', '2', '3'].map(comment)
  db.exec(`CREATE TEMP TRIGGER fail_first_draft BEFORE UPDATE OF draft_finished_at ON incoming_replies
    WHEN OLD.id=${ids[0]} AND NEW.draft_finished_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'Synthetic draft storage failure'); END`)
  requestDrafts(ids.slice(0, 2))
  const done = drainReplyDrafts().catch((error: Error) => error.message)
  await tick()
  held.shift()!.done(undefined)
  await tick()
  // The remaining worker is still running; resuming must not reclaim its old marker.
  db.prepare("UPDATE incoming_replies SET draft_started_at='2020-01-01T00:00:00Z' WHERE id=?").run(ids[1])
  requestDrafts([ids[2]])
  resumeBackgroundWork()
  await tick()
  expect(getReply(ids[1])?.draft_started_at).not.toBeNull()
  expect(mocks.draft).toHaveBeenCalledTimes(2)
  held.shift()!.done(undefined)
  await tick()
  expect(mocks.draft).toHaveBeenCalledTimes(3)
  held.shift()!.done(undefined)
  expect(await done).toBe('Synthetic draft storage failure')
  await settleBackgroundWork()
})

describe('pacing replies like a person', () => {
  beforeEach(() => {
    mocks.publish.mockReset().mockImplementation(async (id: number) => {
      db.prepare("UPDATE posts SET status='published' WHERE id=?").run(id)
      return { ok: true }
    })
  })

  beforeAll(async () => {
    realPublisher.due = (await vi.importActual<typeof import('../src/lib/services/publisher')>('../src/lib/services/publisher')).dueForPublish
  })

  it('routes replies approved without a publish request through the queue, so the scheduler keeps the gap', async () => {
    // Any hour of the real clock is inside the posting window for this test.
    setSettings({ active_hours_start: 0, active_hours_end: 24 })
    const [a, b] = ['a', 'b'].map(approved)
    const { publishDue } = await import('../src/lib/scheduler/jobs')
    await publishDue()
    await settleBackgroundWork()
    expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id])
    expect(replyGapUntil()).toBeGreaterThan(Date.now())
    expect(getPost(b.id)?.publish_requested_at).not.toBeNull()
    // A second scheduler tick during the gap must not post the waiting reply directly.
    await publishDue()
    await settleBackgroundWork()
    expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([a.id])
  })

  it('posts only replies when the post automation is off and only the reply automation is on', async () => {
    const env = await import('@/lib/env')
    vi.mocked(env.isPostAutomationEnabled).mockReturnValue(false)
    try {
      setSettings({ active_hours_start: 0, active_hours_end: 24 })
      const post = createDraft({ type: 'post', text: '승인된 일반글' }, { forceStatus: 'approved' })
      if (!post.ok) throw new Error(post.error)
      const reply = approved('only-reply')
      const { publishDue } = await import('../src/lib/scheduler/jobs')
      await publishDue()
      await settleBackgroundWork()
      expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([reply.id])
      expect(getPost(post.id)).toMatchObject({ status: 'approved' })
    } finally {
      vi.mocked(env.isPostAutomationEnabled).mockReturnValue(true)
    }
  })

  it('holds automatic replies outside the posting hours but still posts what a person pressed', async () => {
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', hourCycle: 'h23' }).format(new Date()))
    const start = (hour + 1) % 24
    setSettings({ active_hours_start: Math.min(start, 23), active_hours_end: Math.min(start, 23) + 1 })
    const auto = approved('auto-night')
    const manual = approved('manual-night')
    requestPublish(auto.id, auto.content_revision, { auto: true })
    requestPublish(manual.id, manual.content_revision)
    await settleBackgroundWork()
    expect(mocks.publish.mock.calls.map((x) => x[0])).toEqual([manual.id])
    // 자동 답글은 대기열에 남아 아침을 기다린다
    expect(getPost(auto.id)).toMatchObject({ status: 'approved', publish_request_auto: 1 })
    expect(getPost(auto.id)?.publish_requested_at).not.toBeNull()
  })

  it('queues approved replies made outside the posting hours and posts them in order once the hours open', async () => {
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', hourCycle: 'h23' }).format(new Date()))
    // A one-hour window that excludes the current Seoul hour.
    const start = (hour + 1) % 24
    setSettings({ active_hours_start: Math.min(start, 23), active_hours_end: Math.min(start, 23) + 1 })
    const a = approved('night-a')
    const b = approved('night-b')
    const { publishDue } = await import('../src/lib/scheduler/jobs')
    await publishDue()
    await settleBackgroundWork()
    // 밤: 대기열에 자동으로 들어가 기다린다 — 승인 대기로 떨어지지 않는다
    expect(mocks.publish).not.toHaveBeenCalled()
    for (const p of [a, b]) expect(getPost(p.id)).toMatchObject({ status: 'approved', publish_request_auto: 1 })
    // 아침: 시작 시각이 되면 게시 잡이 대기열을 깨워 순서대로 올린다
    setSettings({ active_hours_start: 0, active_hours_end: 24 })
    await publishDue()
    await settleBackgroundWork()
    expect(mocks.publish.mock.calls.map((x) => x[0])[0]).toBe(a.id)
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

  it('immediately wakes a feed post when the reply waiting ahead of it is cancelled', async () => {
    const reply = approved('waiting')
    const feed = approved('feed')
    db.prepare("UPDATE posts SET type='post' WHERE id=?").run(feed.id)
    db.prepare("INSERT INTO work_state(key,value) VALUES ('reply_gap_until',?)").run(new Date(Date.now() + 300_000).toISOString())
    requestPublish(reply.id, reply.content_revision)
    requestPublish(feed.id, feed.content_revision)
    await tick()
    expect(mocks.publish).not.toHaveBeenCalled()
    expect(cancelPublish(reply.id)).toMatchObject({ ok: true })
    await settleBackgroundWork()
    expect(mocks.publish).toHaveBeenCalledExactlyOnceWith(feed.id, feed.content_revision, { manual: true })
  })

  it('does not invent a reply gap after an in-progress feed post in its estimates', () => {
    const feed = approved('feed')
    const reply = approved('reply')
    db.prepare("UPDATE posts SET type='post',publish_started_at='2026-01-01T00:00:00Z' WHERE id=?").run(feed.id)
    db.prepare("UPDATE posts SET publish_requested_at='2026-01-01T00:00:00Z'").run()
    const now = Date.now()
    expect(Date.parse(publishEtas(now).get(reply.id)!.at!) - now).toBe(40_000)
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
