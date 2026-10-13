// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CandidateBatch } from '../src/app/queue/candidate-batch'
const mock = vi.hoisted(() => ({ cancel: vi.fn(), notify: vi.fn() }))
vi.mock('../src/app/queue/actions', () => ({ cancelCandidateBatchAction: mock.cancel, discardBatchAction: vi.fn(), dismissBatchErrorAction: vi.fn() }))
vi.mock('../src/components/action-notice', () => ({ useActionNotice: () => ({ notify: mock.notify }), ACTION_NETWORK_ERROR: 'Network error' }))
afterEach(cleanup)

it('shows the planning stage and cancellation acknowledgement without hiding existing work', async () => {
  mock.cancel.mockResolvedValueOnce({ ok: true, message: '진행 중인 작업을 마치고 취소합니다.' })
  render(<CandidateBatch batch={{ id: 1, requested: 5, made: 0, failed: 0, lastError: null, finished: false, stage: 'editing' }} shown={0}>
    <p>이미 생성된 결과</p>
  </CandidateBatch>)
  expect(screen.getByText(/반복·편중 검토 중/)).toBeDefined()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '미시작 생성 취소' })))
  expect(mock.cancel).toHaveBeenCalledWith(1)
  expect(screen.getByText(/취소 대기/)).toBeDefined()
  expect(screen.getByText('이미 생성된 결과')).toBeDefined()
})

it('shows failed-response usage and distinguishes missing usage from a zero charge', () => {
  render(<CandidateBatch batch={{ id: 1, requested: 1, made: 0, failed: 1, lastError: '형식 오류', finished: true,
    usage: { calls: 2, failed: 1, durationMs: 12000, input: 20, output: 5, cacheRead: 0, cacheWrite: 0, unrecorded: 1,
      details: [{ id: 1, task: 'plan_post_topics', model: 'opus', status: 'invalid_output', durationMs: 12000, input: 20, output: 5, cacheRead: 0, cacheWrite: 0, error: '형식 오류' }] },
  }} shown={0}><span /></CandidateBatch>)
  expect(screen.getByText(/AI 요청 2회/)).toBeDefined()
  expect(screen.getByText(/사용량 미확인 1회/)).toBeDefined()
  expect(screen.getByText(/응답 형식 오류/)).toBeDefined()
})
