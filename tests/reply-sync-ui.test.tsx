// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkNow, resetSyncAction } from '../src/app/replies/actions'
import RepliesPage from '../src/app/replies/page'
import { ActionNoticeProvider } from '../src/components/action-notice'
import { SyncProgress } from '../src/app/replies/sync-progress'
import { DEFAULT_SETTINGS } from '../src/lib/default-settings'

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), list: vi.fn(), reset: vi.fn(), replies: vi.fn(), counts: vi.fn(),
  token: vi.fn(), mockMode: vi.fn(), settings: vi.fn(), claude: vi.fn(), revalidate: vi.fn(),
  resetAction: vi.fn(), draft: vi.fn(),
}))
vi.mock('@/lib/services/reply-monitor', () => ({ fetchNewReplies: mocks.fetch, draftPendingReplies: mocks.draft }))
vi.mock('@/lib/services/comment-threads', () => ({
  listCommentGroups: mocks.replies, commentStats: mocks.counts, replyDraftTargets: () => [],
}))
vi.mock('@/lib/services/reply-sync', () => ({ listReplySyncForView: mocks.list, resetReplySync: mocks.reset }))
vi.mock('@/lib/settings', () => ({ hasToken: mocks.token, getSettings: mocks.settings }))
vi.mock('@/lib/env', () => ({ isMockMode: mocks.mockMode }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: mocks.claude }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('../src/app/replies/actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/app/replies/actions')>(),
  resetSyncAction: mocks.resetAction,
}))
vi.mock('../src/app/replies/reply-card', () => ({ ReplyCard: () => <article>Existing collected comment</article> }))

const realActions = await vi.importActual<typeof import('../src/app/replies/actions')>('../src/app/replies/actions')
const blocked = { postId: 42, status: 'blocked' as const, pagesRead: 3, revision: 7,
  error: 'Synthetic collection error', lastCheckedAt: '2026-01-15T10:00:00Z' }
const fetched = { postsChecked: 2, added: 0, duplicates: 0, spam: 0, errors: [] as string[],
  pagesFetched: 4, completedRoots: 1, remainingRoots: 1 }

beforeEach(() => {
  mocks.fetch.mockReset().mockResolvedValue(fetched)
  mocks.list.mockReset().mockReturnValue([blocked])
  mocks.reset.mockReset().mockReturnValue({ ok: true, message: 'Synthetic local reset' })
  mocks.resetAction.mockReset().mockImplementation(realActions.resetSyncAction)
  mocks.token.mockReturnValue(true)
  mocks.mockMode.mockReturnValue(false)
  mocks.claude.mockReturnValue(false)
  mocks.settings.mockReturnValue(DEFAULT_SETTINGS)
  mocks.replies.mockReturnValue([])
  mocks.counts.mockReturnValue({ replyWaiting: 0, drafted: 0, caution: 0, responded: 0, total: 0,
    buckets: { reply: 0, drafted: 0, blank: 0, follow_up: 0, caution: 0, spam: 0, responded: 0, declined: 0, ignored: 0 } })
  mocks.draft.mockReset().mockResolvedValue([])
})
afterEach(cleanup)

describe('collection action feedback', () => {
  it.each([0, 2])('reports partial progress with %s added replies rather than a global empty claim', async (added) => {
    mocks.fetch.mockResolvedValue({ ...fetched, added })
    const result = await checkNow()
    expect(result.ok).toBe(true)
    expect(result.message).toContain('일부 수집')
    expect(result.message).toContain('4페이지 읽음')
    expect(result.message).toContain('게시물 1개 수집 완료')
    expect(result.message).toContain(`새 답글 ${added}개`)
    expect(result.message).toContain('미완료 게시물 1개')
    expect(result.message).toContain('다음 자동 확인 또는 "지금 확인"')
    expect(result.message).not.toContain('새 답글이 없습니다')
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it('does not claim there are no recent posts when every root was deferred or blocked', async () => {
    mocks.fetch.mockResolvedValue({ ...fetched, postsChecked: 0, pagesFetched: 0, completedRoots: 0, remainingRoots: 9 })
    const result = await checkNow()
    expect(result.ok).toBe(true)
    expect(result.message).toContain('미완료 게시물 9개')
    expect(result.message).not.toContain('확인할 대상이 없습니다')
  })

  it.each([0, 3])('keeps errors unsuccessful with %s remaining roots', async (remainingRoots) => {
    mocks.fetch.mockResolvedValue({ ...fetched, remainingRoots, added: 2, spam: 1, errors: ['Synthetic failure'] })
    const result = await checkNow()
    expect(result.ok).toBe(false)
    expect(result.message).toContain('Synthetic failure')
    expect(result.message).toContain('새 답글 2개')
    expect(result.message).toContain('스팸 의심 1개')
    expect(result.message).toContain('4페이지 읽음')
  })

  it('only reports no eligible posts when nothing was checked and nothing remains', async () => {
    mocks.fetch.mockResolvedValue({ ...fetched, postsChecked: 0, pagesFetched: 0, completedRoots: 0, remainingRoots: 0 })
    expect(await checkNow()).toEqual({ ok: true, message: '최근 14일 안에 게시된 글이 없어 확인할 대상이 없습니다.' })
  })

  it('reports completed counts and scopes zero new replies to this check', async () => {
    mocks.fetch.mockResolvedValue({ ...fetched, remainingRoots: 0, completedRoots: 2 })
    const result = await checkNow()
    expect(result.ok).toBe(true)
    expect(result.message).toContain('게시물 2개 수집 완료')
    expect(result.message).toContain('이번 확인에서 수집된 새 답글은 0개')
  })

  it('handles an unknown provider result without retrying', async () => {
    mocks.fetch.mockRejectedValue(new Error('Synthetic transport failure'))
    expect(await checkNow()).toMatchObject({ ok: false, message: expect.stringContaining('수집 결과를 확인하지 못했습니다') })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['without Claude', false, []],
    ['with Claude', true, []],
    ['after a collection error', true, ['Synthetic failure']],
  ])('only collects and never drafts %s', async (_label, claude, errors) => {
    mocks.claude.mockReturnValue(claude)
    mocks.fetch.mockResolvedValue({ ...fetched, remainingRoots: 0, completedRoots: 2, added: 2, errors })
    const result = await checkNow()
    expect(mocks.draft).not.toHaveBeenCalled()
    expect(result.message).toContain('새 답글 2개를 수집했습니다')
    expect(result.message).toContain('모두 만들기')
    expect(result.message).not.toContain('초안 0개')
  })

  it('does not fetch without a token outside mock mode', async () => {
    mocks.token.mockReturnValue(false)
    expect((await checkNow()).ok).toBe(false)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})

describe('local reset action', () => {
  it.each([[0, 1], [-1, 1], [1.5, 1], [1, -1], [1, 1.5], [NaN, 1], [1, Infinity],
    [Number.MAX_SAFE_INTEGER + 1, 0], [1, Number.MAX_SAFE_INTEGER + 1], ['42', 0], [42, null]])(
    'rejects invalid post/revision %s/%s before accessing the helper', async (postId, revision) => {
      expect((await resetSyncAction(postId as number, revision as number)).ok).toBe(false)
      expect(mocks.reset).not.toHaveBeenCalled()
      expect(mocks.revalidate).not.toHaveBeenCalled()
      expect(mocks.fetch).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])('passes the expected revision and revalidates only replies (ok: %s)', async (ok) => {
    mocks.token.mockReturnValue(false)
    mocks.reset.mockReturnValue({ ok, message: ok ? 'Reset locally' : 'Synthetic revision conflict' })
    expect(await resetSyncAction(42, 0)).toEqual({ ok, message: ok ? 'Reset locally' : 'Synthetic revision conflict' })
    expect(mocks.reset).toHaveBeenCalledExactlyOnceWith(42, 0)
    expect(mocks.revalidate).toHaveBeenCalledExactlyOnceWith('/replies')
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.token).not.toHaveBeenCalled()
  })
})

describe('collection progress UI', () => {
  it('renders incomplete progress above comments without fetching or resetting on page load', async () => {
    mocks.replies.mockReturnValue([{ rootPostId: 1, rootText: 'Root', rootPermalink: null, rootPublishedAt: null, counts: { total: 1, replyWaiting: 1, drafted: 0, caution: 0, blank: 0, declined: 0 }, draftTargets: [],
      comments: [{ id: 10, status: 'new', is_spam: 0, hidden_at: null, liked_at: null, fetched_at: '2026-01-15T10:00:00Z', follow_ups: [] }] }])
    render(<ActionNoticeProvider>{await RepliesPage({ searchParams: Promise.resolve({ reply: '10' }) })}</ActionNoticeProvider>)
    expect(mocks.replies).toHaveBeenCalledWith({ filter: 'all', replyId: 10 })
    expect(mocks.list).toHaveBeenCalledTimes(1)
    const heading = screen.getByText('답글 수집 진행')
    const comment = screen.getByText('Existing collected comment')
    expect(heading.compareDocumentPosition(comment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText(/3페이지 읽음/)).toBeDefined()
    expect(screen.getByText(blocked.error)).toBeDefined()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.reset).not.toHaveBeenCalled()
    expect(mocks.resetAction).not.toHaveBeenCalled()
  })

  it('offers resets only for blocked or errored incomplete roots', () => {
    render(<SyncProgress rows={[blocked,
      { ...blocked, postId: 43, status: 'pending', error: null },
      { ...blocked, postId: 44, status: 'pending', lastCheckedAt: null },
      { ...blocked, postId: 45, status: 'complete', error: null },
    ]} />)
    expect(screen.getAllByRole('button', { name: /수집 위치 초기화/ })).toHaveLength(2)
    expect(screen.queryByText('게시물 #45')).toBeNull()
    expect(screen.getByText(/아직 확인하지 않았습니다/)).toBeDefined()
  })

  it('requires explicit confirmation and cancellation has no side effects', () => {
    render(<SyncProgress rows={[blocked]} />)
    fireEvent.click(screen.getByRole('button', { name: '게시물 #42 수집 위치 초기화' }))
    expect(screen.getByText(/이미 수집된 댓글은 삭제되지 않습니다/)).toBeDefined()
    expect(mocks.resetAction).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '취소' }))
    expect(screen.queryByRole('button', { name: '확인, 수집 위치만 초기화' })).toBeNull()
    expect(mocks.resetAction).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('keeps the confirmed revision and root context while busy and after a conflict', async () => {
    let resolve!: (value: { ok: boolean; message: string }) => void
    mocks.resetAction.mockImplementation(() => new Promise((done) => { resolve = done }))
    const { rerender } = render(<SyncProgress rows={[blocked]} />)
    fireEvent.click(screen.getByRole('button', { name: '게시물 #42 수집 위치 초기화' }))
    rerender(<SyncProgress rows={[{ ...blocked, revision: 8 }]} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '확인, 수집 위치만 초기화' })) })
    expect(mocks.resetAction).toHaveBeenCalledExactlyOnceWith(42, 7)
    expect((screen.getByRole('button', { name: '초기화 중...' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '취소' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(blocked.error)).toBeDefined()
    await act(async () => { resolve({ ok: false, message: 'Synthetic revision conflict' }) })
    expect(screen.getByRole('alert').textContent).toContain('게시물 #42')
    expect(screen.getByRole('alert').textContent).toContain('Synthetic revision conflict')
    expect(screen.getByRole('button', { name: '확인, 수집 위치만 초기화' })).toBeDefined()
    expect(mocks.resetAction).toHaveBeenCalledTimes(1)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('preserves root context after transport errors and never retries automatically', async () => {
    mocks.resetAction.mockRejectedValue(new Error('Unknown response'))
    render(<SyncProgress rows={[blocked]} />)
    fireEvent.click(screen.getByRole('button', { name: '게시물 #42 수집 위치 초기화' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '확인, 수집 위치만 초기화' })) })
    expect(screen.getByRole('alert').textContent).toContain('게시물 #42')
    expect(screen.getByRole('alert').textContent).toContain('초기화 응답을 확인하지 못했습니다')
    expect(screen.getByText(blocked.error)).toBeDefined()
    expect(mocks.resetAction).toHaveBeenCalledTimes(1)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('keeps success feedback if revalidation removes the last progress row, without starting collection', async () => {
    const { rerender } = render(<SyncProgress rows={[blocked]} />)
    fireEvent.click(screen.getByRole('button', { name: '게시물 #42 수집 위치 초기화' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '확인, 수집 위치만 초기화' })) })
    rerender(<SyncProgress rows={[]} />)
    expect(screen.getByText('Synthetic local reset')).toBeDefined()
    expect(screen.getByText('게시물 #42')).toBeDefined()
    expect(screen.getByText(/이미 수집된 댓글은 유지됩니다/)).toBeDefined()
    expect(screen.queryByRole('button', { name: '확인, 수집 위치만 초기화' })).toBeNull()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.reset).toHaveBeenCalledExactlyOnceWith(42, 7)
  })

  it('renders nothing when there is no incomplete progress or action feedback', () => {
    const { container } = render(<SyncProgress rows={[]} />)
    expect(container.innerHTML).toBe('')
  })
})
