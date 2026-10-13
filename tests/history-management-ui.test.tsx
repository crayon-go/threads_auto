// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackEntry } from '../src/app/queue/feedback/feedback-entry'
import HistoryPage from '../src/app/queue/history/page'
import FeedbackPage from '../src/app/queue/feedback/page'
import type { FeedbackEntry as Entry } from '../src/lib/services/post-feedback'
import { db } from './setup'

const mock = vi.hoisted(() => ({ update: vi.fn(), remove: vi.fn(), notify: vi.fn() }))
vi.mock('../src/app/queue/feedback/actions', () => ({ updateFeedbackAction: mock.update, deleteFeedbackAction: mock.remove }))
vi.mock('../src/components/action-notice', () => ({ useActionNotice: () => ({ notify: mock.notify }), ACTION_NETWORK_ERROR: '응답 미확인' }))
afterEach(cleanup)

const entry = (patch: Partial<Entry> = {}): Entry => ({ id: 1, post_id: 7, content_revision: 2, scope: 'expression',
  kind: 'expression_cliche', note: '기존 메모', original_text: '기록 당시 본문', original_point: '기존 소재', revision: 0,
  created_at: '2026-10-13T00:00:00Z', updated_at: '2026-10-13T00:00:00Z', existing_post_id: 7, current_revision: 3, active: true, ...patch })

it('keeps edited input and the original revision when another screen changes the feedback', async () => {
  mock.update.mockResolvedValueOnce({ ok: false, message: '다른 곳에서 변경됐습니다.' })
  const view = render(<FeedbackEntry row={entry()} updatedLabel="방금" />)
  fireEvent.click(screen.getByRole('button', { name: '수정' }))
  fireEvent.change(screen.getByLabelText('피드백 메모'), { target: { value: '보관할 내 입력' } })
  view.rerender(<FeedbackEntry row={entry({ revision: 1, note: '다른 탭의 수정' })} updatedLabel="방금" />)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '저장' })))
  expect(mock.update).toHaveBeenCalledWith(1, 0, 'expression_cliche', '보관할 내 입력')
  expect((screen.getByLabelText('피드백 메모') as HTMLInputElement).value).toBe('보관할 내 입력')
  fireEvent.click(screen.getByRole('button', { name: '수정 취소' }))
  expect(screen.getByText('다른 탭의 수정')).toBeDefined()
})

it('keeps a failed deletion visible and removes a topic preference only after success', async () => {
  mock.remove.mockRejectedValueOnce(new Error('Lost response')).mockResolvedValueOnce({ ok: true, message: '소재 좋아요를 취소했습니다.' })
  render(<FeedbackEntry row={entry({ scope: 'topic', kind: 'topic_like' })} updatedLabel="방금" />)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '소재 좋아요 취소' })))
  expect(screen.getByText('응답 미확인')).toBeDefined()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '소재 좋아요 취소' })))
  expect(screen.queryByText('기록 당시 본문')).toBeNull()
})

it('renders a real historical batch even after the queue was dismissed, with missing usage distinguished', async () => {
  db.prepare("INSERT INTO candidate_batches(id,requested,made,finished_at,dismissed_at) VALUES (7,1,1,'2026-10-13T01:00:00Z','2026-10-13T02:00:00Z')").run()
  render(await HistoryPage({ searchParams: Promise.resolve({ batch: '7' }) }))
  expect(screen.getByRole('heading', { name: '생성 이력 #7' })).toBeDefined()
  expect(screen.getByText(/과거 작업의 사용량을 0으로 추정하지 않습니다/)).toBeDefined()
  expect(screen.getByText(/연결 기록이 없습니다/)).toBeDefined()
})

it('renders active feedback with its preserved source after the original post was deleted', async () => {
  db.prepare("INSERT INTO post_feedback(post_id,content_revision,scope,kind,note,original_text) VALUES (99,1,'expression','expression_forced','억지 다짐 빼기','삭제된 글의 보관 원문')").run()
  render(await FeedbackPage({ searchParams: Promise.resolve({}) }))
  expect(screen.getByRole('heading', { name: '현재 본문에 반영되는 표현 의견' })).toBeDefined()
  expect(screen.getByText('현재 반영')).toBeDefined()
  expect(screen.getByText('글 #99 · 현재 게시물 없음')).toBeDefined()
  expect(screen.getByText('삭제된 글의 보관 원문')).toBeDefined()
})
