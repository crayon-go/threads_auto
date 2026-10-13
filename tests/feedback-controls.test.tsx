// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackControls } from '../src/app/queue/feedback-controls'
const mock = vi.hoisted(() => ({ save: vi.fn(), rewrite: vi.fn(), notify: vi.fn() }))
vi.mock('../src/app/queue/actions', () => ({ feedbackAction: mock.save, rewriteExpressionAction: mock.rewrite }))
vi.mock('../src/components/action-notice', () => ({ useActionNotice: () => ({ notify: mock.notify }), ACTION_NETWORK_ERROR: '응답 미확인' }))
afterEach(cleanup)

it('sends expression-only feedback with the current revision and retains input after an unknown rewrite', async () => {
  mock.rewrite.mockRejectedValueOnce(new Error('Synthetic lost response'))
  render(<FeedbackControls postId={7} revision={3} disabled={false} />)
  fireEvent.change(screen.getByLabelText('개선할 표현'), { target: { value: 'expression_cliche' } })
  fireEvent.change(screen.getByLabelText('표현 개선 메모'), { target: { value: '끝에 다짐을 붙이지 말기' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '소재 유지·표현만 다시쓰기' })))
  expect(mock.rewrite).toHaveBeenCalledWith(7, 3, 'expression_cliche', '끝에 다짐을 붙이지 말기')
  expect((screen.getByLabelText('표현 개선 메모') as HTMLInputElement).value).toBe('끝에 다짐을 붙이지 말기')
  expect(mock.notify).toHaveBeenCalledWith({ ok: false, message: '응답 미확인' })
})

it('shows stored topic preference independently from expression feedback', () => {
  render(<FeedbackControls postId={7} revision={3} disabled={false} initial={{ topicLiked: true, expression: 'expression_forced', note: '억지 반전 빼기' }} />)
  expect((screen.getByRole('button', { name: '소재 좋아요 기록됨' }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByLabelText('개선할 표현') as HTMLSelectElement).value).toBe('expression_forced')
  expect((screen.getByLabelText('표현 개선 메모') as HTMLInputElement).value).toBe('억지 반전 빼기')
})
