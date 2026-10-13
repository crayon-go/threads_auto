import { beforeEach, expect, it, vi } from 'vitest'
import { createDraft, rejectPost } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { commentStats, listCommentGroups, replyDraftTargets } from '../src/lib/services/comment-threads'
import { draftReplyFor, getReply, recentDeclinedReplies, regenerateReplyDraft, resetReply } from '../src/lib/services/reply-monitor'
import { requestDrafts, settleBackgroundWork } from '@/lib/services/background-work'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true, generateStructured: vi.fn(), withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/services/reply-monitor', async () => await import('../src/lib/services/reply-monitor'))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

beforeEach(() => {
  mocks.generate.mockReset().mockResolvedValue({ ok: true, text: 'Synthetic answer', mocked: false })
})

function root() {
  const draft = createDraft({ text: 'Synthetic root' }, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  db.prepare("UPDATE posts SET status='published', threads_media_id='root', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(draft.id)
  return draft.id
}

function comment(rootId: number, id: string, text = `Comment ${id}`) {
  return Number(db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,author_username,spam_score)
    VALUES (?,?,'root',?,?,0)`).run(id, rootId, text, `user_${id}`).lastInsertRowid)
}

async function drafted(id: number) {
  const draft = await draftReplyFor(id, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  return getPost(draft.postId)!
}

const bucket = (id: number) => listCommentGroups().flatMap(g => g.comments).find(c => c.id === id)

it('moves a comment whose reply draft was rejected to declined, not back to waiting', async () => {
  const id = comment(root(), 'c1')
  const draft = await drafted(id)
  expect(rejectPost(draft.id, null, draft.content_revision)).toEqual({ ok: true })
  expect(getReply(id)).toMatchObject({ status: 'ignored', decline_reason: null, replied_post_id: draft.id })
  expect(getReply(id)?.declined_at).not.toBeNull()
  expect(bucket(id)).toBeDefined()
  expect(commentStats()).toMatchObject({ replyWaiting: 0, drafted: 0, buckets: { declined: 0, ignored: 1 } })
  expect(listCommentGroups()[0].counts).toMatchObject({ declined: 1 })
  expect(listCommentGroups({ filter: 'declined' }).flatMap(g => g.comments.map(c => c.id))).toEqual([id])
  expect(replyDraftTargets()).toEqual([])
  expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: false })
  // 사유 없이 거절한 것은 다음 초안에 넘기지 않는다
  expect(recentDeclinedReplies()).toEqual([])
})

it('hands the reason and the rejected reply to the next draft for another comment', async () => {
  const rootId = root()
  const first = comment(rootId, 'c1', 'First question')
  const second = comment(rootId, 'c2')
  const draft = await drafted(first)
  rejectPost(draft.id, '너무 길고 설명조', draft.content_revision)
  const declined = [{ comment: 'First question', reply: 'Synthetic answer', reason: '너무 길고 설명조' }]
  expect(recentDeclinedReplies()).toEqual(declined)
  await drafted(second)
  expect(mocks.generate.mock.calls[1][0].declined).toEqual(declined)
  // 거절한 답글은 '최근 내 답글' 에 넣지 않는다
  expect(mocks.generate.mock.calls[1][0].recentMine).toEqual([])
  await drafted(comment(rootId, 'c3'))
  expect(mocks.generate.mock.calls[2][0].recentMine).toEqual(['Synthetic answer'])
})

it('undoes a decline back to waiting and forgets its reason', async () => {
  const id = comment(root(), 'c1')
  const draft = await drafted(id)
  rejectPost(draft.id, '별로', draft.content_revision)
  expect(resetReply(id)).toMatchObject({ ok: true, message: expect.stringContaining('응답 거절을 풀고') })
  expect(getReply(id)).toMatchObject({ status: 'new', declined_at: null, decline_reason: null, replied_post_id: null })
  expect(bucket(id)?.status).toBe('new')
  expect(recentDeclinedReplies()).toEqual([])
})

it('leaves comments alone when an ordinary post is rejected', () => {
  const id = comment(root(), 'c1')
  const post = createDraft({ text: 'Synthetic post' }, { forceStatus: 'pending' })
  if (!post.ok) throw new Error(post.error)
  rejectPost(post.id, '별로', getPost(post.id)!.content_revision)
  expect(getReply(id)).toMatchObject({ status: 'new', declined_at: null })
})

it('regenerates a reply draft for the same comment without declining it', async () => {
  const id = comment(root(), 'c1')
  const old = await drafted(id)
  mocks.generate.mockResolvedValue({ ok: true, text: 'Second answer', mocked: false })
  expect(regenerateReplyDraft(old.id, old.content_revision + 1)).toMatchObject({ ok: false, error: expect.stringContaining('변경') })
  expect(regenerateReplyDraft(old.id, old.content_revision)).toEqual({ ok: true, replyId: id })
  expect(getPost(old.id)?.status).toBe('rejected')
  expect(getReply(id)).toMatchObject({ status: 'new', replied_post_id: null, declined_at: null })
  // 새 초안은 대기열이 만든다
  requestDrafts([id])
  await settleBackgroundWork()
  const now = getReply(id)!
  expect(now).toMatchObject({ status: 'drafted', draft_outcome: 'made', declined_at: null })
  expect(getPost(now.replied_post_id!)).toMatchObject({ status: 'pending', text: 'Second answer', reply_to_threads_id: 'c1' })
  // 이미 바뀐 초안으로는 다시 만들지 않는다
  expect(regenerateReplyDraft(old.id, getPost(old.id)!.content_revision)).toMatchObject({ ok: false })
})

it('leaves the comment waiting with the reason when the new draft cannot be made', async () => {
  const id = comment(root(), 'c1')
  const old = await drafted(id)
  mocks.generate.mockResolvedValue({ ok: false, error: 'overloaded' })
  expect(regenerateReplyDraft(old.id, old.content_revision)).toMatchObject({ ok: true })
  requestDrafts([id])
  await settleBackgroundWork()
  expect(getReply(id)).toMatchObject({ status: 'new', replied_post_id: null, declined_at: null, draft_outcome: 'failed', draft_error: 'overloaded' })
})
