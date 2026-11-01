import { beforeEach, expect, it, vi } from 'vitest'
import { createDraft, approvePost } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { publishPost } from '@/lib/services/publisher'
import { checkReplies } from '@/lib/scheduler/jobs'
import { setSetting } from '@/lib/settings'
import { conversationHistory, draftReplyFor, draftPendingReplies, fetchNewReplies, getReply, hideReply, ignoreReply, markSpam, resetReply } from '../src/lib/services/reply-monitor'
import { api, db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), hide: vi.fn(), conversation: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true }))
vi.mock('@/lib/clients/threads', async () => ({ ...(await import('./setup')).api, manageReply: mocks.hide,
  getConversation: async (...args: unknown[]) => ({ replies: await mocks.conversation(...args), nextCursor: null }) }))
vi.mock('@/lib/services/reply-monitor', async () => {
  const real = await import('../src/lib/services/reply-monitor')
  return { ...real, fetchNewReplies: async () => ({ added: 0, errors: [], postsChecked: 1, duplicates: 0, spam: 0,
    pagesFetched: 1, completedRoots: 1, remainingRoots: 0 }) }
})

beforeEach(() => {
  mocks.generate.mockReset().mockResolvedValue({ ok: true, text: '그 부분은 저도 공감해요.', mocked: false })
  mocks.hide.mockReset().mockResolvedValue(undefined)
  mocks.conversation.mockReset().mockResolvedValue([])
})

function incoming() {
  const root = createDraft({ text: '원글' }, { forceStatus: 'pending' })
  if (!root.ok) throw new Error(root.error)
  db.prepare("UPDATE posts SET status='published',threads_media_id='root-media' WHERE id=?").run(root.id)
  return Number(db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,spam_score)
    VALUES ('target',?,'root-media','어떻게 생각하세요?',0)`).run(root.id).lastInsertRowid)
}

async function approvedReply(id: number) {
  const draft = await draftReplyFor(id, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  expect(approvePost(draft.postId)).toEqual({ ok: true })
  return draft.postId
}

it('ignoring cancels an approved reply and resetting never revives its old post', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  expect(ignoreReply(id)).toMatchObject({ ok: true, message: expect.stringContaining('취소') })
  expect(getPost(postId)?.status).toBe('rejected')
  expect(approvePost(postId)).toMatchObject({ ok: false })
  expect(resetReply(id)).toMatchObject({ ok: true })
  expect(getReply(id)?.replied_post_id).toBeNull()
  expect(approvePost(postId)).toMatchObject({ ok: false })
  expect(api.publishContainer).not.toHaveBeenCalled()
})

it('stops local replies before hiding, even when the remote hide fails', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  mocks.hide.mockImplementationOnce(async () => {
    expect(getPost(postId)?.status).toBe('rejected')
    throw new Error('Synthetic hide failure')
  })
  expect(await hideReply(id, true)).toMatchObject({ ok: false, message: expect.stringContaining('자동 응답은 중단') })
  expect(getReply(id)).toMatchObject({ status: 'ignored', hidden_at: null })
})

it('does not claim to cancel a request already sent or erase its uncertainty', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  db.prepare("UPDATE posts SET status='publishing',publication_uncertain=1 WHERE id=?").run(postId)
  expect(ignoreReply(id)).toMatchObject({ message: expect.stringContaining('취소를 확정할 수 없습니다') })
  expect(getPost(postId)).toMatchObject({ status: 'publishing', publication_uncertain: 1 })
  expect(resetReply(id)).toMatchObject({ ok: false })
})

it('keeps the stop intent after spam is cleared while a dispatched request fails', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  api.publishContainer.mockImplementationOnce(async () => {
    markSpam(id, true)
    markSpam(id, false)
    throw new api.ThreadsApiError('Synthetic rejection', 429)
  })
  const publishing = publishPost(postId)
  await vi.advanceTimersByTimeAsync(31_000)
  expect(await publishing).toMatchObject({ ok: false, retryable: false })
  expect(getReply(id)).toMatchObject({ status: 'ignored', is_spam: 0 })
  expect(getPost(postId)).toMatchObject({ status: 'rejected', publication_uncertain: 0 })
})

it('rechecks the incoming state after container preparation, before publishing', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  api.getContainerStatus.mockImplementationOnce(async () => {
    db.prepare('UPDATE incoming_replies SET is_spam=1 WHERE id=?').run(id)
    return { status: 'FINISHED' }
  })
  const publishing = publishPost(postId)
  await vi.advanceTimersByTimeAsync(31_000)
  expect(await publishing).toMatchObject({ ok: false, retryable: false })
  expect(getPost(postId)?.status).toBe('rejected')
  expect(api.publishContainer).not.toHaveBeenCalled()
})

it('walks through our previous reply to the earlier peer comment but does not answer the follow-up', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  db.prepare("UPDATE posts SET status='published',threads_media_id='our-reply' WHERE id=?").run(postId)
  const next = Number(db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,spam_score)
    VALUES ('next',?,'our-reply','고마워요',0)`).run(getReply(id)!.root_post_id).lastInsertRowid)
  expect(conversationHistory(getReply(next)!)).toEqual([
    { from: 'them', text: '어떻게 생각하세요?' }, { from: 'me', text: '그 부분은 저도 공감해요.' },
  ])
  // A follow-up under our answer only gets a heart; a draft left over from before that rule is still cancelled.
  expect(await draftReplyFor(next, { forceStatus: 'pending' })).toMatchObject({ ok: false, error: expect.stringContaining('대댓글') })
  const legacy = createDraft({ type: 'reply', text: '예전 대댓글 답', reply_to_threads_id: 'next', parent_post_id: getReply(id)!.root_post_id }, { forceStatus: 'approved' })
  if (!legacy.ok) throw new Error(legacy.error)
  db.prepare("UPDATE incoming_replies SET status='drafted',replied_post_id=? WHERE id=?").run(legacy.id, next)
  expect(markSpam(id, true)).toMatchObject({ ok: true })
  expect(getPost(legacy.id)?.status).toBe('rejected')
  expect(getPost(postId)?.status).toBe('published')
})

it('records no-response decisions once without creating an empty draft', async () => {
  const id = incoming()
  mocks.generate.mockResolvedValueOnce({ ok: true, text: '', mocked: false, skip: true, reason: '대화가 끝났습니다.' })
  expect(await draftReplyFor(id)).toMatchObject({ ok: false, skipped: true })
  expect(getReply(id)).toMatchObject({ status: 'ignored', replied_post_id: null })
  expect(await draftPendingReplies()).toEqual([])
  expect(mocks.generate).toHaveBeenCalledTimes(1)
})

it('does not auto-reply to unclassified comments and holds review-needed replies', async () => {
  const id = incoming()
  setSetting('auto_publish', true)
  db.prepare('UPDATE incoming_replies SET spam_score=NULL WHERE id=?').run(id)
  expect(await draftPendingReplies()).toEqual([])
  expect(mocks.generate).not.toHaveBeenCalled()
  mocks.generate.mockResolvedValueOnce({ ok: true, text: '확인이 필요한 답변', mocked: false, reviewReason: '사실 확인 필요' })
  const result = await draftReplyFor(id, { forceStatus: 'pending' })
  if (!result.ok) throw new Error(result.error)
  expect(getPost(result.postId)).toMatchObject({ status: 'pending', error: expect.stringContaining('사실 확인 필요') })
})

it('only collects on the scheduled check and leaves drafting to the person', async () => {
  const id = incoming()
  await checkReplies()
  expect(getReply(id)).toMatchObject({ status: 'new', replied_post_id: null })
  expect(mocks.generate).not.toHaveBeenCalled()
})

it('drafts automatically after the scheduled check when comment automation is on', async () => {
  setSetting('reply_auto_draft', true)
  const id = incoming()
  await checkReplies()
  const reply = getReply(id)
  expect(reply).toMatchObject({ status: 'drafted' })
  expect(getPost(reply!.replied_post_id!)).toMatchObject({ status: 'pending', publish_requested_at: null })
})

it('auto-publish only takes effect together with automatic drafting', async () => {
  setSetting('reply_auto_publish', true)
  const id = incoming()
  await checkReplies()
  expect(getReply(id)).toMatchObject({ status: 'new', replied_post_id: null })
  setSetting('reply_auto_draft', true)
  setSetting('last_reply_check_at', '')
  await checkReplies()
  const post = getPost(getReply(id)!.replied_post_id!)
  expect(post).toMatchObject({ status: 'approved' })
  expect(post?.publish_requested_at).not.toBeNull()
})

it('does not revive months-old comments automatically after a restart', async () => {
  const id = incoming()
  db.prepare("UPDATE incoming_replies SET timestamp='2000-01-01T00:00:00Z' WHERE id=?").run(id)
  expect(await draftPendingReplies()).toEqual([])
  expect(mocks.generate).not.toHaveBeenCalled()
  expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: true })
})

it('updates edited peer text and cancels the answer to the previous wording', async () => {
  const id = incoming()
  const postId = await approvedReply(id)
  db.prepare("UPDATE posts SET published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(getReply(id)!.root_post_id)
  mocks.conversation.mockResolvedValueOnce([{ id: 'target', text: '질문 내용을 바꿨어요.' }])
  await fetchNewReplies()
  expect(getReply(id)).toMatchObject({ text: '질문 내용을 바꿨어요.', status: 'ignored' })
  expect(getPost(postId)?.status).toBe('rejected')
})
