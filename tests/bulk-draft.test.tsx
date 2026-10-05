// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActionNoticeBanner, ActionNoticeProvider } from '../src/components/action-notice'
import type { BatchProgress } from '../src/lib/services/background-work'

const mocks = vi.hoisted(() => ({ bulk: vi.fn(), stop: vi.fn() }))
vi.mock('../src/app/replies/actions', () => ({ bulkDraftAction: mocks.bulk, stopDraftsAction: mocks.stop }))
const { BulkDraftButton } = await import('../src/app/replies/bulk-draft')

beforeEach(() => {
  mocks.bulk.mockReset().mockResolvedValue({ ok: true, message: '답글 초안 3개를 대기열에 넣었습니다.' })
  mocks.stop.mockReset().mockResolvedValue({ ok: true, message: '남은 1개를 취소했습니다.' })
})
afterEach(() => cleanup())

const progress = (p: Partial<BatchProgress>): BatchProgress => ({ total: 3, done: 0, made: 0, skipped: 0, flagged: 0, failed: 0, ...p })

function view(queued: number, batch: BatchProgress | null, ids = [1, 2, 3]) {
  return (
    <ActionNoticeProvider>
      <ActionNoticeBanner />
      <BulkDraftButton scope="all" ids={ids} claudeReady label="모두 만들기" queued={queued} batch={batch} />
      <BulkDraftButton scope={7} ids={[3]} claudeReady label="이 글" queued={queued} batch={batch} />
    </ActionNoticeProvider>
  )
}

it('hands the whole batch to the server in one quick request instead of waiting on each draft', async () => {
  render(view(0, null))
  await act(async () => { fireEvent.click(screen.getByText(/모두 만들기 3개/)) })
  expect(mocks.bulk).toHaveBeenCalledExactlyOnceWith([1, 2, 3])
  expect(screen.getByText(/대기열에 넣었습니다/)).toBeTruthy()
})

it('shows the server-side progress, blocks a second batch, and reports the tally when the queue empties', async () => {
  const { rerender } = render(view(2, progress({ done: 1, made: 1 })))
  expect(screen.getByText(/초안 만드는 중 1\/3 · 초안 1/)).toBeTruthy()
  expect(screen.getByText(/이 글 1개/).closest('button')!.disabled).toBe(true)
  rerender(view(0, progress({ done: 3, made: 1, skipped: 1, flagged: 1 }), []))
  expect(screen.getByText(/만들기를 마쳤습니다: 3\/3 · 초안 1 · 응답 생략 1 · 주의·스팸 1/)).toBeTruthy()
  expect(screen.getByText(/이 글 1개/).closest('button')!.disabled).toBe(false)
})

it('stops by cancelling the requests the server has not started', async () => {
  const { rerender } = render(view(2, progress({ done: 1, made: 1 })))
  await act(async () => { fireEvent.click(screen.getByText('멈추기')) })
  expect(mocks.stop).toHaveBeenCalledTimes(1)
  rerender(view(0, progress({ total: 2, done: 2, made: 1, failed: 1 })))
  expect(screen.getByText(/마쳤습니다: 2\/2 · 초안 1 · 실패 1.*다시 시도하세요/)).toBeTruthy()
})

it('cannot start without targets or a Claude key', () => {
  render(<ActionNoticeProvider>
    <BulkDraftButton scope="all" ids={[]} claudeReady label="빈 목록" queued={0} batch={null} />
    <BulkDraftButton scope={1} ids={[1]} claudeReady={false} label="키 없음" queued={0} batch={null} />
  </ActionNoticeProvider>)
  expect(screen.getByText(/빈 목록 0개/).closest('button')!.disabled).toBe(true)
  expect(screen.getByText(/키 없음 1개/).closest('button')!.disabled).toBe(true)
})
