import { beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { approvePost } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { publishPost } from '@/lib/services/publisher'
import { setSetting } from '@/lib/settings'
import { captureReplyCredential, getReplySync, MAX_REPLY_SYNC_PAGES, resetReplySync } from '@/lib/services/reply-sync'
import { draftReplyFor, fetchNewReplies, fetchRepliesFor, getReply } from '../src/lib/services/reply-monitor'
import { api, db } from './setup'

const mocks = vi.hoisted(() => ({ conversation: vi.fn(), generate: vi.fn(), classify: vi.fn() }))
vi.mock('@/lib/clients/threads', async () => ({ ...(await import('./setup')).api, getConversation: mocks.conversation }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true, generateStructured: mocks.classify, withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

beforeEach(() => {
  mocks.conversation.mockReset().mockResolvedValue({ replies: [], nextCursor: null })
  mocks.generate.mockReset().mockResolvedValue({ ok: true, text: 'Synthetic answer', mocked: false })
  mocks.classify.mockReset().mockResolvedValue({ is_spam: false, score: 0, reason: 'Synthetic verdict' })
})

function root(media = '100') {
  return Number(db.prepare(`INSERT INTO posts(type,text,status,threads_media_id,published_at)
    VALUES ('post','Synthetic root','published',?,strftime('%Y-%m-%dT%H:%M:%SZ','now'))`).run(media).lastInsertRowid)
}

function page(id: string, nextCursor: string | null = null) {
  return { replies: [{ id, text: `Question with enough text for classification ${id}`, replied_to: { id: '100' } }], nextCursor }
}

function fourPages() {
  mocks.conversation.mockResolvedValueOnce(page('1', 'cursor-a')).mockResolvedValueOnce(page('2', 'cursor-b'))
    .mockResolvedValueOnce(page('3', 'cursor-c')).mockResolvedValueOnce(page('4'))
}

function incoming(id = '1') {
  return db.prepare('SELECT * FROM incoming_replies WHERE threads_reply_id=?').get(id) as { id: number; text: string; spam_score: number | null }
}

it('queues an all-post collection after a single-post collection instead of returning its limited result', async () => {
  const first = root('100')
  root('200')
  let release!: (value: { replies: never[]; nextCursor: null }) => void
  mocks.conversation.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  const single = fetchRepliesFor(first)
  const all = fetchNewReplies()
  expect(fetchRepliesFor(first)).toBe(single)
  expect(fetchNewReplies()).toBe(all)
  expect(all).not.toBe(single)
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
  release({ replies: [], nextCursor: null })
  expect(await single).toMatchObject({ postsChecked: 1 })
  expect(await all).toMatchObject({ postsChecked: 2 })
  expect(mocks.conversation).toHaveBeenCalledTimes(3)
  expect(getReplySync(first)?.status).toBe('complete')
})

it('serializes different single-post requests and coalesces requests already waiting in the queue', async () => {
  const first = root('100')
  const second = root('200')
  let release!: (value: { replies: never[]; nextCursor: null }) => void
  mocks.conversation.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  const a = fetchRepliesFor(first)
  const b = fetchRepliesFor(second)
  expect(fetchRepliesFor(second)).toBe(b)
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
  release({ replies: [], nextCursor: null })
  await Promise.all([a, b])
  expect(mocks.conversation.mock.calls.map(([media]) => media)).toEqual(['100', '200'])
})

it('checkpoints three of four pages, blocks drafting/classification, and completes on the next invocation', async () => {
  const id = root()
  const credential = captureReplyCredential()
  fourPages()
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 1, pagesFetched: 3, added: 3, completedRoots: 0, remainingRoots: 1, errors: [] })
  expect(getReplySync(id)).toMatchObject({ status: 'pending', pages_read: 3, next_cursor: 'cursor-c' })
  expect(JSON.parse(getReplySync(id)!.seen_cursors)).toEqual(['cursor-a', 'cursor-b', 'cursor-c'].map(c => createHash('sha256').update(c).digest('hex')))
  expect(mocks.conversation.mock.calls.map(call => call[1])).toEqual([null, 'cursor-a', 'cursor-b'].map(after => ({ after, limit: 50, expectedCredential: credential })))
  expect(mocks.classify).not.toHaveBeenCalled()
  expect(await draftReplyFor(incoming().id, { forceStatus: 'pending' })).toMatchObject({ ok: false })
  expect(mocks.generate).not.toHaveBeenCalled()
  expect(await fetchNewReplies()).toMatchObject({ pagesFetched: 1, added: 1, completedRoots: 1, remainingRoots: 0 })
  expect(getReplySync(id)).toMatchObject({ status: 'complete', pages_read: 4, next_cursor: null })
  expect(mocks.classify).toHaveBeenCalledTimes(4)
})

it('reaches the 151st reply and observes an existing owned answer before enabling automatic responses', async () => {
  const id = root('99999')
  for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
    mocks.conversation.mockResolvedValueOnce({
      replies: Array.from({ length: 50 }, (_, i) => ({ id: String(pageIndex * 50 + i + 1),
        text: `Synthetic question ${pageIndex * 50 + i + 1}`, replied_to: { id: '99999' } })),
      nextCursor: `page-${pageIndex + 1}`,
    })
  }
  mocks.conversation.mockResolvedValueOnce({ replies: [{ id: '151', text: 'Already answered externally',
    replied_to: { id: '1' }, is_reply_owned_by_me: true }], nextCursor: null })
  expect(await fetchNewReplies()).toMatchObject({ added: 150, pagesFetched: 3, remainingRoots: 1 })
  expect(await draftReplyFor(incoming('1').id)).toMatchObject({ ok: false })
  expect(mocks.generate).not.toHaveBeenCalled()
  expect(await fetchNewReplies()).toMatchObject({ added: 0, pagesFetched: 1, completedRoots: 1, remainingRoots: 0 })
  expect(getReplySync(id)?.status).toBe('complete')
  expect(getReply(incoming('1').id)?.status).toBe('responded')
  expect(db.prepare('SELECT COUNT(*) AS n FROM incoming_replies').get()).toEqual({ n: 151 })
  expect(mocks.conversation).toHaveBeenCalledTimes(4)
})

it.each(['before publication', 'during preparation'])('waits without cancelling an approved reply when collection becomes incomplete %s', async (stage) => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1'))
  await fetchNewReplies()
  const drafted = await draftReplyFor(incoming().id)
  if (!drafted.ok) throw new Error(drafted.error)
  expect(approvePost(drafted.postId).ok).toBe(true)
  const revision = getPost(drafted.postId)!.content_revision
  if (stage === 'before publication') resetReplySync(id, getReplySync(id)!.revision)
  else api.getContainerStatus.mockImplementationOnce(async () => {
    resetReplySync(id, getReplySync(id)!.revision)
    return { status: 'FINISHED' }
  })
  const pending = publishPost(drafted.postId)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await pending).toMatchObject({ ok: false, retryable: true })
  expect(getPost(drafted.postId)).toMatchObject({ status: 'approved', content_revision: revision, attempt_count: 0, publication_uncertain: 0 })
  expect(api.publishContainer).not.toHaveBeenCalled()
  mocks.conversation.mockResolvedValueOnce(page('1'))
  await fetchNewReplies()
  const resumed = publishPost(drafted.postId)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await resumed).toMatchObject({ ok: true })
  expect(api.publishContainer).toHaveBeenCalledTimes(1)
})

it('continues other roots after a locally rejected malformed page', async () => {
  const first = root('100')
  root('200')
  mocks.conversation.mockRejectedValueOnce(Object.assign(new api.ThreadsApiError('Invalid local page', 400), { requestSent: false }))
    .mockResolvedValueOnce({ replies: [], nextCursor: null })
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 2, pagesFetched: 1, completedRoots: 1, remainingRoots: 1 })
  expect(getReplySync(first)?.status).toBe('blocked')
})

it('retains the first page on second-page failure, redacts secrets, and resumes after module reload', async () => {
  const id = root()
  const token = captureReplyCredential().token
  mocks.conversation.mockResolvedValueOnce(page('1', 'secret-cursor')).mockRejectedValueOnce(new Error(`failure ${token} secret-cursor`))
  const result = await fetchNewReplies()
  expect(result).toMatchObject({ pagesFetched: 1, added: 1, completedRoots: 0, remainingRoots: 1 })
  expect(incoming()).toBeDefined()
  expect(getReplySync(id)).toMatchObject({ status: 'pending', next_cursor: 'secret-cursor', pages_read: 1 })
  expect(JSON.stringify(result.errors)).not.toContain(token)
  expect(JSON.stringify(result.errors)).not.toContain('secret-cursor')
  expect(getReplySync(id)!.error).not.toContain('secret-cursor')
  vi.resetModules()
  const reloaded = await import('../src/lib/services/reply-monitor')
  mocks.conversation.mockResolvedValueOnce(page('2'))
  expect(await reloaded.fetchNewReplies()).toMatchObject({ added: 1, completedRoots: 1 })
  expect(mocks.conversation.mock.lastCall?.[1].after).toBe('secret-cursor')
})

it.each(['credential', 'credential-revision', 'user', 'text', 'media', 'status', 'uncertain', 'revision', 'type'])('discards a final page after %s changes without modifying the old checkpoint', async change => {
  const id = root()
  fourPages()
  await fetchNewReplies()
  let claimed: ReturnType<typeof getReplySync>
  mocks.conversation.mockReset().mockImplementationOnce(async () => {
    claimed = getReplySync(id)
    if (change === 'credential') setSetting('threads_access_token', 'rotated-synthetic-token')
    else if (change === 'credential-revision') setSetting('token_credential_revision', captureReplyCredential().revision + 1)
    else if (change === 'user') setSetting('threads_user_id', 'new-user')
    else db.prepare(`UPDATE posts SET ${({ text: "text='changed'", media: "threads_media_id='200'", status: "status='failed'", uncertain: 'publication_uncertain=1', revision: 'content_revision=content_revision+1', type: "type='reply'" } as Record<string, string>)[change]} WHERE id=?`).run(id)
    return page('stale')
  })
  expect(await fetchNewReplies()).toMatchObject({ added: 0, pagesFetched: 0, completedRoots: 0, remainingRoots: 1 })
  expect(incoming('stale')).toBeUndefined()
  expect(getReplySync(id)).toEqual(claimed!)
  expect(mocks.classify).not.toHaveBeenCalled()
})

it.each(['reset', 'collector'])('%s fences stale writes independently; same-instance calls coalesce', async actor => {
  const id = root()
  let finish!: (value: ReturnType<typeof page>) => void
  mocks.conversation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const old = fetchNewReplies()
  const coalesced = fetchNewReplies()
  expect(coalesced).toBe(old)
  expect(getReplySync(id)).toMatchObject({ status: 'pending', pages_read: 0, next_cursor: null })
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
  if (actor === 'reset') {
    expect(resetReplySync(id, getReplySync(id)!.revision).ok).toBe(true)
  } else {
    vi.resetModules()
    const competing = await import('../src/lib/services/reply-monitor')
    mocks.conversation.mockResolvedValueOnce(page('winner'))
    expect(await competing.fetchNewReplies()).toMatchObject({ completedRoots: 1 })
  }
  const checkpoint = getReplySync(id)
  finish(page('loser'))
  expect(await old).toMatchObject({ added: 0, completedRoots: 0 })
  expect(await coalesced).toEqual(await old)
  expect(incoming('loser')).toBeUndefined()
  expect(getReplySync(id)).toEqual(checkpoint)
})

it('rolls back ingestion and checkpoint when owned-answer cancellation fails', async () => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1'))
  await fetchNewReplies()
  const draft = await draftReplyFor(incoming().id)
  if (!draft.ok) throw new Error(draft.error)
  expect(approvePost(draft.postId)).toEqual({ ok: true })
  db.exec(`CREATE TRIGGER fail_cancellation BEFORE UPDATE OF status ON posts
    WHEN NEW.status='rejected' BEGIN SELECT RAISE(ABORT,'Synthetic cancellation failure'); END`)
  mocks.conversation.mockResolvedValueOnce({ replies: [{ id: 'owned', text: 'Answer', replied_to: { id: '1' }, is_reply_owned_by_me: true }], nextCursor: 'next' })
  expect(await fetchNewReplies()).toMatchObject({ added: 0, pagesFetched: 0, remainingRoots: 1 })
  expect(incoming('owned')).toBeUndefined()
  expect(getReply(incoming().id)?.status).toBe('drafted')
  expect(getPost(draft.postId)?.status).toBe('approved')
  expect(getReplySync(id)).toMatchObject({ status: 'pending', next_cursor: null, pages_read: 0 })
})

it('blocks a cursor cycle spanning invocations and excludes the unchanged blocked root until reset', async () => {
  const id = root()
  fourPages()
  await fetchNewReplies()
  mocks.conversation.mockReset().mockResolvedValueOnce(page('4', 'cursor-a'))
  expect(await fetchNewReplies()).toMatchObject({ remainingRoots: 1, completedRoots: 0 })
  expect(getReplySync(id)).toMatchObject({ status: 'blocked', next_cursor: 'cursor-c', pages_read: 3 })
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 0, pagesFetched: 0, remainingRoots: 1 })
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
  const revision = getReplySync(id)!.revision
  setSetting('threads_access_token', 'new-synthetic-token')
  mocks.conversation.mockResolvedValueOnce(page('new-account'))
  await fetchNewReplies()
  expect(mocks.conversation.mock.lastCall?.[1].after).toBeNull()
  expect(getReplySync(id)?.status).toBe('complete')
  expect(getReplySync(id)!.revision).toBeGreaterThan(revision)
})

it('restarts completed sweeps from page one and catches edits to old comments', async () => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1'))
  await fetchNewReplies()
  const draft = await draftReplyFor(incoming().id)
  if (!draft.ok) throw new Error(draft.error)
  approvePost(draft.postId)
  const revision = getReplySync(id)!.revision
  mocks.conversation.mockResolvedValueOnce({ replies: [{ id: '1', text: 'Edited old comment' }], nextCursor: null })
  expect(await fetchNewReplies()).toMatchObject({ duplicates: 1, added: 0, completedRoots: 1 })
  expect(mocks.conversation.mock.lastCall?.[1].after).toBeNull()
  expect(getReplySync(id)).toMatchObject({ pages_read: 1, seen_cursors: '[]' })
  expect(getReplySync(id)!.revision).toBeGreaterThan(revision)
  expect(incoming().text).toBe('Edited old comment')
  expect(getPost(draft.postId)?.status).toBe('rejected')
})

it('continues partial scans after the root ages out of the lookback', async () => {
  const id = root()
  fourPages()
  await fetchNewReplies()
  db.prepare("UPDATE posts SET published_at='2000-01-01' WHERE id=?").run(id)
  expect(await fetchNewReplies()).toMatchObject({ pagesFetched: 1, completedRoots: 1, remainingRoots: 0 })
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 0, remainingRoots: 0 })
})

it('counts all eligible roots and prioritizes never-checked roots beyond the first thirty', async () => {
  const ids = Array.from({ length: 35 }, (_, i) => root(String(100 + i)))
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 30, pagesFetched: 30, completedRoots: 30, remainingRoots: 5 })
  mocks.conversation.mockClear()
  await fetchNewReplies()
  expect(mocks.conversation.mock.calls.slice(0, 5).map(call => call[0])).toEqual(ids.slice(30).map((_, i) => String(130 + i)))
})

it('caps total attempts including failures and admits no more GETs after 120 seconds', async () => {
  Array.from({ length: 35 }, (_, i) => root(String(100 + i)))
  mocks.conversation.mockRejectedValue(new Error('Synthetic transient failure'))
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 30, pagesFetched: 0, completedRoots: 0, remainingRoots: 35 })
  expect(mocks.conversation).toHaveBeenCalledTimes(30)
  mocks.conversation.mockReset().mockImplementationOnce(async () => {
    vi.setSystemTime(Date.now() + 120_001)
    return page('late', 'continue')
  })
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 1, pagesFetched: 1, added: 1, remainingRoots: 35 })
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
})

it.each([400, 404, 410])('blocks terminal HTTP %s without advancing its checkpoint', async status => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1', 'saved')).mockRejectedValueOnce(new api.ThreadsApiError('Synthetic terminal failure', status))
  await fetchNewReplies()
  expect(getReplySync(id)).toMatchObject({ status: 'blocked', next_cursor: 'saved', pages_read: 1 })
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 0, remainingRoots: 1 })
})

it('blocks a malformed persisted checkpoint before any GET, preserving comments and cursor', async () => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1', 'saved')).mockRejectedValueOnce(new Error('Synthetic transient failure'))
  await fetchNewReplies()
  db.prepare("UPDATE reply_sync_state SET seen_cursors='[\"unhashed-cursor\"]' WHERE post_id=?").run(id)
  const revision = getReplySync(id)!.revision
  mocks.conversation.mockClear()
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 0, pagesFetched: 0, remainingRoots: 1 })
  expect(mocks.conversation).not.toHaveBeenCalled()
  expect(getReplySync(id)).toMatchObject({ status: 'blocked', next_cursor: 'saved', pages_read: 1, revision: revision + 1 })
  expect(incoming()).toBeDefined()
})

it('rejects an entire malformed page and never persists or follows a URL as a cursor', async () => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce({ ...page('invalid'), nextCursor: 'https://example.invalid/next?access_token=synthetic-secret' })
  expect(await fetchNewReplies()).toMatchObject({ added: 0, pagesFetched: 0, remainingRoots: 1 })
  expect(incoming('invalid')).toBeUndefined()
  expect(getReplySync(id)).toMatchObject({ status: 'blocked', next_cursor: null, pages_read: 0 })
  expect(JSON.stringify(getReplySync(id))).not.toContain('https://')
  expect(JSON.stringify(getReplySync(id))).not.toContain(captureReplyCredential().token)
  expect(mocks.conversation).toHaveBeenCalledTimes(1)
})

it.each([false, true])('allows the thousandth page only if terminal (hasMore=%s)', async hasMore => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1', 'saved')).mockRejectedValueOnce(new Error('Synthetic transient failure'))
  await fetchNewReplies()
  const cursors = Array.from({ length: MAX_REPLY_SYNC_PAGES - 1 }, (_, i) => `cursor-${i}`)
  db.prepare('UPDATE reply_sync_state SET pages_read=?,next_cursor=?,seen_cursors=? WHERE post_id=?')
    .run(cursors.length, cursors.at(-1), JSON.stringify(cursors.map(c => createHash('sha256').update(c).digest('hex'))), id)
  mocks.conversation.mockResolvedValueOnce(page('last', hasMore ? 'one-too-many' : null))
  expect(await fetchNewReplies()).toMatchObject({ pagesFetched: hasMore ? 0 : 1, completedRoots: hasMore ? 0 : 1, remainingRoots: hasMore ? 1 : 0 })
  expect(getReplySync(id)).toMatchObject({ status: hasMore ? 'blocked' : 'complete', pages_read: hasMore ? 999 : 1000 })
})

it('never treats generic API code 100 as permission to reset a saved cursor', async () => {
  const id = root()
  const failure = Object.assign(new api.ThreadsApiError('Synthetic code 100', 500), { code: 100 })
  mocks.conversation.mockResolvedValueOnce(page('1', 'saved')).mockRejectedValueOnce(failure)
  await fetchNewReplies()
  expect(getReplySync(id)).toMatchObject({ status: 'pending', next_cursor: 'saved', pages_read: 1 })
  await fetchNewReplies()
  expect(mocks.conversation.mock.lastCall?.[1].after).toBe('saved')
})

it('shares the thirty-attempt budget across multi-page roots and leaves deferred roots untouched', async () => {
  const ids = Array.from({ length: 35 }, (_, i) => root(String(100 + i)))
  let cursor = 0
  mocks.conversation.mockImplementation(async () => ({ replies: [], nextCursor: `cursor-${++cursor}` }))
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 10, pagesFetched: 30, completedRoots: 0, remainingRoots: 35 })
  expect(getReplySync(ids[9])).toMatchObject({ pages_read: 3, status: 'pending' })
  expect(getReplySync(ids[10])).toBeUndefined()
  mocks.conversation.mockClear()
  await fetchNewReplies()
  expect(mocks.conversation.mock.calls[0][0]).toBe('110')
})

it('filters partial roots before the classification limit so another root can progress', async () => {
  root()
  root('200')
  mocks.conversation.mockResolvedValueOnce({ replies: Array.from({ length: 6 }, (_, i) => page(String(i)).replies[0]), nextCursor: 'a' })
    .mockResolvedValueOnce({ replies: [], nextCursor: 'b' }).mockResolvedValueOnce({ replies: [], nextCursor: 'c' })
    .mockResolvedValueOnce(page('ready'))
  expect(await fetchNewReplies()).toMatchObject({ completedRoots: 1, remainingRoots: 1 })
  expect(mocks.classify).toHaveBeenCalledTimes(1)
  expect(incoming('ready').spam_score).toBe(0)
  expect(incoming('0').spam_score).toBeNull()
})

it('discards classification after credential rotation and admits no further AI work', async () => {
  root()
  mocks.conversation.mockResolvedValueOnce({ replies: [page('1').replies[0], page('2').replies[0]], nextCursor: null })
  mocks.classify.mockImplementationOnce(async () => {
    setSetting('threads_access_token', 'rotated-synthetic-token')
    return { is_spam: true, score: 1, reason: 'Stale verdict' }
  })
  expect(await fetchNewReplies()).toMatchObject({ pagesFetched: 1, spam: 0, completedRoots: 0, remainingRoots: 1 })
  expect(mocks.classify).toHaveBeenCalledTimes(1)
  expect(incoming('1').spam_score).toBeNull()
  expect(incoming('2').spam_score).toBeNull()
})

it('does not classify an earlier completed root if its snapshot changes during a later GET', async () => {
  const first = root()
  root('200')
  mocks.conversation.mockResolvedValueOnce(page('1')).mockImplementationOnce(async () => {
    db.prepare("UPDATE posts SET text='Changed root' WHERE id=?").run(first)
    return { replies: [], nextCursor: null }
  })
  expect(await fetchNewReplies()).toMatchObject({ completedRoots: 1, remainingRoots: 1 })
  expect(mocks.classify).not.toHaveBeenCalled()
  expect(incoming().spam_score).toBeNull()
})

it('resets a changed media binding from page one without resetting its revision', async () => {
  const id = root()
  fourPages()
  await fetchNewReplies()
  const revision = getReplySync(id)!.revision
  db.prepare("UPDATE posts SET threads_media_id='200' WHERE id=?").run(id)
  mocks.conversation.mockReset().mockResolvedValueOnce({ replies: [], nextCursor: null })
  await fetchNewReplies()
  expect(mocks.conversation.mock.lastCall).toEqual(['200', { after: null, limit: 50, expectedCredential: captureReplyCredential() }])
  expect(getReplySync(id)).toMatchObject({ media_id: '200', status: 'complete', pages_read: 1, seen_cursors: '[]' })
  expect(getReplySync(id)!.revision).toBeGreaterThan(revision)
  expect(incoming()).toBeDefined()
})

const missingRoot = () => Object.assign(new api.ThreadsApiError('Object does not exist', 400), { code: 100, subcode: 33 })
const publishedAt = (id: number) => (db.prepare('SELECT published_at FROM posts WHERE id=?').get(id) as { published_at: string }).published_at
const threadsTime = (iso: string, offsetMs = 0) => new Date(Date.parse(iso) + offsetMs).toISOString().replace(/\.\d+Z$/, '+0000')

it('relinks a root deleted and reposted on Threads, then collects the repost in the same run', async () => {
  const id = root('100')
  db.prepare('INSERT INTO incoming_replies(threads_reply_id,root_post_id,text,fetched_at) VALUES (?,?,?,?)').run('old', id, 'On the deleted post', publishedAt(id))
  mocks.conversation.mockRejectedValueOnce(missingRoot()).mockResolvedValueOnce({ replies: [{ id: 'new', text: 'Question on the repost' }], nextCursor: null })
  api.listOwnThreads.mockResolvedValueOnce({ complete: true, items: [
    { id: '900', text: 'Synthetic\n\nroot', permalink: 'https://www.threads.com/@me/post/repost', timestamp: threadsTime(publishedAt(id), 90 * 60_000) },
    { id: '901', text: 'Another post', permalink: null, timestamp: threadsTime(publishedAt(id), 60_000) },
  ] })
  expect(await fetchNewReplies()).toMatchObject({ errors: [], completedRoots: 1, remainingRoots: 0, added: 1, gone: 1 })
  expect(mocks.conversation.mock.calls.map(([media]) => media)).toEqual(['100', '900'])
  expect(getPost(id)).toMatchObject({ threads_media_id: '900', permalink: 'https://www.threads.com/@me/post/repost', threads_removed_at: null })
  expect(getReplySync(id)).toMatchObject({ media_id: '900', status: 'complete' })
})

it('drops a root deleted on Threads without a repost instead of leaving it blocked', async () => {
  const id = root('100')
  db.prepare('INSERT INTO incoming_replies(threads_reply_id,root_post_id,text,fetched_at) VALUES (?,?,?,?)').run('old', id, 'On the deleted post', publishedAt(id))
  mocks.conversation.mockRejectedValueOnce(missingRoot())
  api.listOwnThreads.mockResolvedValueOnce({ complete: true, items: [] })
  expect(await fetchNewReplies()).toMatchObject({ errors: [], remainingRoots: 0 })
  expect(getPost(id)?.threads_removed_at).toBeTruthy()
  expect(getReplySync(id)).toBeUndefined()
  expect(db.prepare('SELECT gone_at FROM incoming_replies WHERE threads_reply_id=?').get('old')).toMatchObject({ gone_at: expect.any(String) })
  mocks.conversation.mockClear()
  expect(await fetchNewReplies()).toMatchObject({ postsChecked: 0, remainingRoots: 0 })
  expect(mocks.conversation).not.toHaveBeenCalled()
})

it.each([
  ['the original still appears in the list', true, [{ id: '100' }]],
  ['the list was not read to the end', false, []],
  ['two reposts match', true, [{ id: '900' }, { id: '901' }]],
])('keeps the checkpoint when deletion is uncertain because %s', async (_, complete, ids) => {
  const id = root('100')
  mocks.conversation.mockRejectedValueOnce(missingRoot())
  api.listOwnThreads.mockResolvedValueOnce({ complete, items: ids.map(({ id: media }) =>
    ({ id: media, text: 'Synthetic root', permalink: null, timestamp: threadsTime(publishedAt(id), 60_000) })) })
  await fetchNewReplies()
  expect(getPost(id)).toMatchObject({ threads_media_id: '100', threads_removed_at: null })
  expect(getReplySync(id)?.status).toBe('blocked')
})

it('retries a blocked root from page one after a day without a manual reset', async () => {
  const id = root()
  mocks.conversation.mockResolvedValueOnce(page('1', 'saved')).mockRejectedValueOnce(new api.ThreadsApiError('Synthetic terminal failure', 400))
  await fetchNewReplies()
  expect(getReplySync(id)).toMatchObject({ status: 'blocked', next_cursor: 'saved' })
  db.prepare("UPDATE reply_sync_state SET last_checked_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-25 hours') WHERE post_id=?").run(id)
  mocks.conversation.mockClear().mockResolvedValueOnce(page('1'))
  expect(await fetchNewReplies()).toMatchObject({ completedRoots: 1, remainingRoots: 0 })
  expect(mocks.conversation.mock.calls[0][1].after).toBeNull()
  expect(getReplySync(id)).toMatchObject({ status: 'complete', pages_read: 1 })
})

it('classifies every new comment in one collection, not only the first five', async () => {
  root('100')
  const replies = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, text: `Question with enough text for classification ${i}`, replied_to: { id: '100' } }))
  mocks.conversation.mockResolvedValueOnce({ replies, nextCursor: null })
  await fetchNewReplies()
  // 판정이 끝난 댓글만 자동 초안 대상이 된다 — 12개 모두 판정돼야 한 번의 확인에서 모두 초안을 만든다
  expect(replies.map((r) => incoming(r.id).spam_score)).toEqual(replies.map(() => 0))
  expect(mocks.classify).toHaveBeenCalledTimes(12)
})
