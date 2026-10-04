// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActionNoticeBanner, ActionNoticeProvider } from '../src/components/action-notice'
import type { BulkDraftResult } from '../src/app/replies/actions'

const mocks = vi.hoisted(() => ({ draft: vi.fn() }))
vi.mock('../src/app/replies/actions', () => ({ draftForBulk: mocks.draft }))
const { BulkDraftButton } = await import('../src/app/replies/bulk-draft')

/** 요청마다 직접 끝낼 수 있게 붙잡아 둔다 */
let pending: { id: number; resolve: (r: BulkDraftResult) => void }[] = []
beforeEach(() => {
  pending = []
  mocks.draft.mockReset().mockImplementation((id: number) => new Promise<BulkDraftResult>((resolve) => pending.push({ id, resolve })))
})
afterEach(() => cleanup())

function view() {
  return render(
    <ActionNoticeProvider>
      <ActionNoticeBanner />
      <BulkDraftButton scope="all" ids={[1, 2, 3]} claudeReady label="모두 만들기" />
      <BulkDraftButton scope={7} ids={[3]} claudeReady label="이 글" />
    </ActionNoticeProvider>,
  )
}
async function finish(outcome: BulkDraftResult['outcome']) {
  const next = pending.shift()!
  await act(async () => { next.resolve({ outcome, message: '' }) })
}

it('sends each comment once, two at a time, and reports the tally', async () => {
  view()
  fireEvent.click(screen.getByText(/모두 만들기 3개/))
  expect(mocks.draft.mock.calls.map(c => c[0])).toEqual([1, 2])
  expect(screen.getByText(/이 글 1개/).closest('button')!.disabled).toBe(true)
  await finish('made')
  expect(mocks.draft.mock.calls.map(c => c[0])).toEqual([1, 2, 3])
  expect(screen.getByText(/초안 만드는 중 1\/3 · 초안 1/)).toBeTruthy()
  await finish('skipped')
  await finish('flagged')
  expect(screen.getByText(/만들기를 마쳤습니다: 3\/3 · 초안 1 · 응답 생략 1 · 주의·스팸 1/)).toBeTruthy()
  expect(screen.getByText(/이 글 1개/).closest('button')!.disabled).toBe(false)
})

it('stops sending after 멈추기 but lets the requests in flight finish', async () => {
  view()
  fireEvent.click(screen.getByText(/모두 만들기 3개/))
  fireEvent.click(screen.getByText('멈추기'))
  expect(screen.getByText('멈추는 중')).toBeTruthy()
  await finish('made')
  await finish('made')
  expect(mocks.draft).toHaveBeenCalledTimes(2)
  expect(screen.getByText(/만들기를 멈췄습니다: 2\/3 · 초안 2/)).toBeTruthy()
})

it('counts a request that never answered as a failure', async () => {
  mocks.draft.mockRejectedValueOnce(new Error('network'))
  view()
  await act(async () => { fireEvent.click(screen.getByText(/이 글 1개/)) })
  expect(screen.getByText(/마쳤습니다: 1\/1 · 실패 1.*다시 시도하세요/)).toBeTruthy()
})

it('cannot start without targets or a Claude key', () => {
  render(<ActionNoticeProvider>
    <BulkDraftButton scope="all" ids={[]} claudeReady label="빈 목록" />
    <BulkDraftButton scope={1} ids={[1]} claudeReady={false} label="키 없음" />
  </ActionNoticeProvider>)
  expect(screen.getByText(/빈 목록 0개/).closest('button')!.disabled).toBe(true)
  expect(screen.getByText(/키 없음 1개/).closest('button')!.disabled).toBe(true)
})
