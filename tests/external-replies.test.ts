import { beforeEach, expect, it, vi } from 'vitest'
import { approvePost, createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { publishPost } from '@/lib/services/publisher'
import { conversationBlockReason, hasObservedOwnedAnswer, replyPublishBlockReason } from '@/lib/services/reply-safety'
import { draftPendingReplies, draftReplyFor, fetchNewReplies, getReply, ignoreReply, resetReply, saveManualReply } from '../src/lib/services/reply-monitor'
import { api, db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), conversation: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/clients/threads', async () => ({ ...(await import('./setup')).api,
  getConversation: async (...args: unknown[]) => ({ replies: await mocks.conversation(...args), nextCursor: null }) }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

const generated = { ok: true, text: 'Synthetic answer', mocked: false }
beforeEach(() => {
  mocks.generate.mockReset().mockResolvedValue(generated)
  mocks.conversation.mockReset().mockResolvedValue([])
})

function root() {
  const draft = createDraft({ text: 'Synthetic root' }, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  db.prepare("UPDATE posts SET status='published', threads_media_id='root', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(draft.id)
  return draft.id
}

function incoming(rootId: number) {
  return Number(db.prepare(`INSERT INTO incoming_replies
    (threads_reply_id,root_post_id,parent_reply_id,text,spam_score)
    VALUES ('target',?,'root','Question',0)`).run(rootId).lastInsertRowid)
}

function observeOwned(rootId: number, id = 'external', parent = 'target') {
  db.prepare(`INSERT INTO incoming_replies
    (threads_reply_id,root_post_id,parent_reply_id,text,is_reply_owned_by_me)
    VALUES (?,?,?,'Owned answer',1)`).run(id, rootId, parent)
}

async function approved(id: number) {
  const draft = await draftReplyFor(id, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  expect(approvePost(draft.postId)).toEqual({ ok: true })
  return draft.postId
}

it.each([false, true])('reconciles an owned child before its parent, across fetches=%s, without manufacturing posts', async (separate) => {
  root()
  const child = { id: 'external', text: 'Owned answer', replied_to: { id: 'target' }, is_reply_owned_by_me: true }
  const parent = { id: 'target', text: 'Thanks', replied_to: { id: 'root' } }
  mocks.conversation.mockResolvedValueOnce(separate ? [child] : [child, parent])
  await fetchNewReplies()
  if (separate) {
    mocks.conversation.mockResolvedValueOnce([parent])
    await fetchNewReplies()
  }
  expect(db.prepare("SELECT status,replied_post_id FROM incoming_replies WHERE threads_reply_id='target'").get())
    .toEqual({ status: 'responded', replied_post_id: null })
  expect(db.prepare('SELECT COUNT(*) AS count FROM posts').get()).toEqual({ count: 1 })
  expect(await draftPendingReplies()).toEqual([])
  expect(mocks.generate).not.toHaveBeenCalled()
})

it('reconciles previously stored owned answers even with no recent roots to fetch', async () => {
  const rootId = root()
  const id = incoming(rootId)
  observeOwned(rootId)
  db.prepare("UPDATE posts SET published_at='2000-01-01' WHERE id=?").run(rootId)
  await fetchNewReplies()
  expect(getReply(id)?.status).toBe('responded')
  expect(mocks.conversation).not.toHaveBeenCalled()
})

it('refreshes a previously incomplete owned observation before reconciling', async () => {
  const rootId = root()
  const id = incoming(rootId)
  db.prepare("INSERT INTO incoming_replies(threads_reply_id,root_post_id,text) VALUES ('external',?,'Thanks')").run(rootId)
  mocks.conversation.mockResolvedValueOnce([{ id: 'external', text: 'Thanks', replied_to: { id: 'target' }, is_reply_owned_by_me: true }])
  await fetchNewReplies()
  expect(getReply(id)?.status).toBe('responded')
})

it('cancels only direct undispatched drafts and keeps the owned answer as incoming evidence', async () => {
  const rootId = root()
  const id = incoming(rootId)
  const postId = await approved(id)
  const revision = getPost(postId)!.content_revision
  observeOwned(rootId)
  await fetchNewReplies()
  expect(getReply(id)?.status).toBe('responded')
  expect(getPost(postId)).toMatchObject({ status: 'rejected', publication_uncertain: 0, content_revision: revision + 1, threads_media_id: null })
  expect(resetReply(id)).toMatchObject({ ok: false })
  await fetchNewReplies()
  expect(getPost(postId)?.content_revision).toBe(revision + 1)
  expect(db.prepare('SELECT COUNT(*) AS count FROM posts').get()).toEqual({ count: 2 })
})

it('preserves an ignored parent and blocks newer descendants after reconciling its owned child', async () => {
  const rootId = root()
  const id = incoming(rootId)
  expect(ignoreReply(id)).toMatchObject({ ok: true })
  const ignored = getReply(id)
  observeOwned(rootId)
  db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,spam_score,timestamp)
    VALUES ('descendant',?,'external','Newer question',0,strftime('%Y-%m-%dT%H:%M:%SZ','now','+1 second'))`).run(rootId)
  const blocked = conversationBlockReason('descendant')
  expect(blocked).not.toBeNull()
  // 아직 Threads 에 있는 댓글들 — 응답에 없으면 지워진 것으로 본다
  mocks.conversation.mockResolvedValueOnce([
    { id: 'target', text: 'Question', replied_to: { id: 'root' } },
    { id: 'descendant', text: 'Newer question', replied_to: { id: 'external' } },
  ])

  await fetchNewReplies()

  expect({ ...getReply(id), seen_scan: null }).toEqual(ignored)
  expect(getReply(id)?.status).toBe('ignored')
  expect(hasObservedOwnedAnswer('target')).toBe(true)
  expect(conversationBlockReason('descendant')).toBe(blocked)
  expect(await draftPendingReplies()).toEqual([])
  expect(mocks.generate).not.toHaveBeenCalled()
})

it.each([
  "status='publishing',publication_uncertain=1",
  "status='failed',publication_uncertain=1",
  "status='publishing',threads_container_id='legacy',container_fingerprint=NULL",
])('preserves local uncertainty when an external answer is observed: %s', async (state) => {
  const rootId = root()
  const id = incoming(rootId)
  const postId = await approved(id)
  db.prepare(`UPDATE posts SET ${state} WHERE id=?`).run(postId)
  const before = getPost(postId)
  observeOwned(rootId)
  await fetchNewReplies()
  expect(getReply(id)).toMatchObject({ status: 'responded', replied_post_id: postId })
  expect(getPost(postId)).toEqual(before)
  expect(api.publishContainer).not.toHaveBeenCalled()
})

it('blocks automatic, direct and manual drafts after a local status reset', async () => {
  const rootId = root()
  const id = incoming(rootId)
  observeOwned(rootId)
  expect(await draftPendingReplies()).toEqual([])
  expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: false })
  expect(saveManualReply(id, 'Human answer', { draftId: null, revision: null, text: 'Question' })).toMatchObject({ ok: false })
  db.prepare("UPDATE incoming_replies SET status='ignored' WHERE id=?").run(id)
  expect(resetReply(id)).toMatchObject({ ok: false })
  expect(mocks.generate).not.toHaveBeenCalled()
})

it.each([false, true])('discards in-flight generation after an external answer, including skip=%s and a status reset', async (skip) => {
  const rootId = root()
  const id = incoming(rootId)
  let finish!: () => void
  mocks.generate.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({ ...generated, skip })
  }))
  const pending = draftReplyFor(id)
  observeOwned(rootId)
  await fetchNewReplies()
  db.prepare("UPDATE incoming_replies SET status='new' WHERE id=?").run(id)
  finish()
  expect(await pending).toMatchObject({ ok: false })
  expect(db.prepare("SELECT COUNT(*) AS count FROM posts WHERE type='reply'").get()).toEqual({ count: 0 })
  expect(getReply(id)?.status).not.toBe('ignored')
  expect(mocks.generate).toHaveBeenCalledTimes(1)
})

it('checks persisted owned answers in the final publication transaction despite a reset target', async () => {
  const rootId = root()
  const id = incoming(rootId)
  const postId = await approved(id)
  api.getContainerStatus.mockImplementationOnce(async () => {
    observeOwned(rootId)
    expect(getReply(id)?.status).toBe('drafted')
    return { status: 'FINISHED' }
  })
  const pending = publishPost(postId)
  await vi.advanceTimersByTimeAsync(31_000)
  expect(await pending).toMatchObject({ ok: false, retryable: false })
  expect(replyPublishBlockReason(getPost(postId)!)).not.toBeNull()
  expect(getPost(postId)?.status).toBe('rejected')
  expect(api.publishContainer).not.toHaveBeenCalled()
})

it('preserves legitimate local publication linkage and only hearts a follow-up below the answer', async () => {
  const rootId = root()
  const id = incoming(rootId)
  const postId = await approved(id)
  db.prepare("UPDATE posts SET status='published',threads_media_id='local-answer' WHERE id=?").run(postId)
  observeOwned(rootId, 'local-answer')
  const next = Number(db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,spam_score)
    VALUES ('follow-up',?,'local-answer','Another question',0)`).run(rootId).lastInsertRowid)
  expect(await draftReplyFor(next, { forceStatus: 'pending' })).toMatchObject({ ok: false, error: expect.stringContaining('대댓글') })
  expect(await draftPendingReplies()).toEqual([])
  // A follow-up draft approved before this rule must not be sent either.
  const legacy = createDraft({ type: 'reply', text: 'Legacy follow-up answer', reply_to_threads_id: 'follow-up', parent_post_id: rootId }, { forceStatus: 'approved' })
  if (!legacy.ok) throw new Error(legacy.error)
  db.prepare("UPDATE incoming_replies SET status='drafted',replied_post_id=? WHERE id=?").run(legacy.id, next)
  mocks.conversation.mockResolvedValueOnce([
    { id: 'target', text: 'Question', replied_to: { id: 'root' } },
    { id: 'follow-up', text: 'Another question', replied_to: { id: 'local-answer' } },
  ])
  await fetchNewReplies()
  expect(getReply(id)).toMatchObject({ status: 'responded', replied_post_id: postId })
  expect(getPost(postId)).toMatchObject({ status: 'published', threads_media_id: 'local-answer' })
  expect(replyPublishBlockReason(getPost(legacy.id)!)).toContain('대댓글')
})
