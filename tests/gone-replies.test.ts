import { beforeEach, expect, it, vi } from 'vitest'
import { approvePost, createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { replyPublishBlockReason } from '@/lib/services/reply-safety'
import { commentStats, listCommentGroups, replyDraftTargets } from '../src/lib/services/comment-threads'
import { draftReplyFor, fetchNewReplies, fetchRepliesFor, getReply } from '../src/lib/services/reply-monitor'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), conversation: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/clients/threads', async () => ({ ...(await import('./setup')).api,
  getConversation: async (...args: unknown[]) => ({ replies: await mocks.conversation(...args), nextCursor: null }) }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

beforeEach(() => {
  mocks.generate.mockReset().mockResolvedValue({ ok: true, text: 'Synthetic answer', mocked: false })
  mocks.conversation.mockReset().mockResolvedValue([])
})

function root() {
  const draft = createDraft({ text: 'Synthetic root' }, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  db.prepare("UPDATE posts SET status='published', threads_media_id='root', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(draft.id)
  return draft.id
}

const reply = (id: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ id, text, replied_to: { id: 'root' }, timestamp: new Date().toISOString(), ...extra })
const idOf = (threadsId: string) =>
  (db.prepare('SELECT id FROM incoming_replies WHERE threads_reply_id=?').get(threadsId) as { id: number }).id
const visible = () => listCommentGroups().flatMap(g => g.comments.map(c => c.threads_reply_id))

it('drops comments that a full scan no longer returns, cancels their drafts, and keeps the rest', async () => {
  root()
  mocks.conversation.mockResolvedValue([reply('keep', '반가워요'), reply('blank', ''), reply('caution', '어디 사세요?'), reply('mine', 'Owned', { is_reply_owned_by_me: true })])
  expect(await fetchNewReplies()).toMatchObject({ added: 3, gone: 0 })
  const draft = await draftReplyFor(idOf('keep'), { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  expect(approvePost(draft.postId)).toEqual({ ok: true })
  expect(visible()).toEqual(expect.arrayContaining(['keep', 'blank', 'caution']))

  // 사람이 Threads 에서 지웠다 — 내 글은 응답에 없어도 지운 것으로 보지 않는다
  mocks.conversation.mockResolvedValue([reply('caution', '어디 사세요?')])
  expect(await fetchNewReplies()).toMatchObject({ gone: 2 })
  expect(getReply(idOf('keep'))?.gone_at).not.toBeNull()
  expect(getReply(idOf('blank'))?.gone_at).not.toBeNull()
  expect(getReply(idOf('mine'))?.gone_at).toBeNull()
  expect(getPost(draft.postId)?.status).toBe('rejected')
  expect(visible()).toEqual(['caution'])
  expect(commentStats()).toMatchObject({ total: 1, caution: 1, replyWaiting: 0 })
  expect(replyDraftTargets()).toEqual([])
  expect(await draftReplyFor(idOf('keep'), { forceStatus: 'pending' })).toMatchObject({ ok: false, error: expect.stringContaining('지워진') })

  // 한 번 지운 것으로 센 댓글은 다시 세지 않는다
  mocks.conversation.mockResolvedValue([])
  expect(await fetchNewReplies()).toMatchObject({ gone: 1 })
  expect(await fetchNewReplies()).toMatchObject({ gone: 0 })
  expect(visible()).toEqual([])
})

it('brings a comment back when Threads returns it again', async () => {
  root()
  mocks.conversation.mockResolvedValue([reply('c1', '반가워요')])
  await fetchNewReplies()
  mocks.conversation.mockResolvedValue([])
  expect(await fetchNewReplies()).toMatchObject({ gone: 1 })
  mocks.conversation.mockResolvedValue([reply('c1', '반가워요')])
  expect(await fetchNewReplies()).toMatchObject({ gone: 0, added: 0 })
  expect(getReply(idOf('c1'))?.gone_at).toBeNull()
  expect(visible()).toEqual(['c1'])
})

it('does not judge deletions from a scan that started before scans were numbered', async () => {
  const rootId = root()
  mocks.conversation.mockResolvedValue([reply('c1', '반가워요')])
  await fetchNewReplies()
  db.prepare("UPDATE reply_sync_state SET scan_id=0, status='pending', pages_read=0, last_completed_at=NULL WHERE post_id=?").run(rootId)
  db.prepare("INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,spam_score) VALUES ('old',?,'root','Old',0)").run(rootId)
  expect(await fetchNewReplies()).toMatchObject({ gone: 0 })
  expect(getReply(idOf('old'))?.gone_at).toBeNull()
  // 다음 전체 수집부터는 판단한다
  expect(await fetchNewReplies()).toMatchObject({ gone: 1 })
})

it('refuses to publish an approved reply whose comment was deleted', async () => {
  root()
  mocks.conversation.mockResolvedValue([reply('c1', '반가워요')])
  await fetchNewReplies()
  const draft = await draftReplyFor(idOf('c1'), { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  db.prepare("UPDATE incoming_replies SET gone_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE threads_reply_id='c1'").run()
  expect(replyPublishBlockReason(getPost(draft.postId)!)).toContain('지워진')
})

it('lists every published post, saying whether its comments were checked, and fetches an old one on request', async () => {
  const recent = root()
  const old = root()
  db.prepare("UPDATE posts SET published_at='2025-12-01T00:00:00Z' WHERE id=?").run(old)
  const groups = () => listCommentGroups().map(g => [g.rootPostId, g.counts.total, g.syncStatus, g.inWindow])
  expect(groups()).toEqual(expect.arrayContaining([[recent, 0, 'never', true], [old, 0, 'never', false]]))
  // 걸러 볼 때는 댓글 없는 글을 넣지 않는다
  expect(listCommentGroups({ filter: 'reply' })).toEqual([])

  mocks.conversation.mockResolvedValue([reply('c1', '반가워요')])
  await fetchNewReplies()
  // '지금 확인' 은 기본 14일 수집 기간이 지난 글을 보지 않는다
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
  expect(groups()).toEqual(expect.arrayContaining([[recent, 1, 'complete', true], [old, 0, 'never', false]]))

  mocks.conversation.mockResolvedValue([reply('old-1', '예전 글 잘 봤어요'), reply('old-2', '저도요')])
  expect(await fetchRepliesFor(old)).toMatchObject({ postsChecked: 1, added: 2, completedRoots: 1 })
  expect(groups()).toEqual(expect.arrayContaining([[old, 2, 'complete', false]]))
  expect(await fetchRepliesFor(999_999)).toMatchObject({ postsChecked: 0 })
})

it('includes a ten-day-old root in the expanded window but excludes a fifteen-day-old completed root', async () => {
  const within = root()
  const outside = root()
  db.prepare("UPDATE posts SET published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-10 days') WHERE id=?").run(within)
  db.prepare("UPDATE posts SET published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-15 days') WHERE id=?").run(outside)
  mocks.conversation.mockResolvedValue([])
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 1 })
  expect(listCommentGroups().find((g) => g.rootPostId === within)).toMatchObject({ inWindow: true, syncStatus: 'complete' })
  expect(listCommentGroups().find((g) => g.rootPostId === outside)).toMatchObject({ inWindow: false, syncStatus: 'never' })
})
