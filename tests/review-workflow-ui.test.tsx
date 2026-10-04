// @vitest-environment jsdom

import { useState, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActionNoticeBanner, ActionNoticeProvider, useActionNotice } from '../src/components/action-notice'
import { PostEditor } from '../src/components/post-editor'
import { ComposeForm } from '../src/app/posts/compose-form'
import { PostRow } from '../src/app/posts/row-actions'
import { ReplyCard, type ReplyCardProps } from '../src/app/replies/reply-card'
import type { PostRow as PostData } from '../src/lib/services/queue'

const actions = vi.hoisted(() => ({
  updatePostAction: vi.fn(), createPostAction: vi.fn(), createThreadAction: vi.fn(),
  deleteAction: vi.fn(), publishNowAction: vi.fn(), withdrawApprovalAction: vi.fn(),
  recoverPublicationAction: vi.fn(), approveAction: vi.fn(), rejectAction: vi.fn(),
}))
const replies = vi.hoisted(() => ({
  writeReplyAction: vi.fn(), draftNow: vi.fn(), ignore: vi.fn(), reset: vi.fn(),
  setSpam: vi.fn(), toggleHide: vi.fn(), setLikedAction: vi.fn(), setCautionAction: vi.fn(),
}))
vi.mock('../src/app/posts/actions', () => actions)
vi.mock('../src/app/replies/actions', () => replies)
vi.mock('../src/app/queue/actions', () => ({ generateSelfThreadAction: vi.fn(), suggestTagAction: vi.fn() }))

beforeEach(() => {
  for (const action of [...Object.values(actions), ...Object.values(replies)]) action.mockReset()
})
afterEach(cleanup)

const post: PostData = {
  id: 7, type: 'post', status: 'pending', text: 'Original text', media_type: 'TEXT',
  topic_tag: 'original', link_attachment: 'https://example.invalid/original',
  reply_to_threads_id: null, parent_post_id: null, threads_container_id: null,
  threads_media_id: null, permalink: null, scheduled_at: '2020-01-01T00:00:00Z',
  published_at: null, attempt_count: 0, error: null, angle: null, voice: null,
  point: null, generated_by: null, reject_reason: null, content_revision: 3,
  generation_token: null, generation_started_at: null, container_fingerprint: null,
  publication_uncertain: 0, content_checked_at: null, publish_checked_at: null, publish_dispatched_at: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}

function Frame({ children }: { children: ReactNode }) {
  return <ActionNoticeProvider><ActionNoticeBanner />{children}</ActionNoticeProvider>
}

it('keeps composition identity after an unknown response and rotates it only after success', async () => {
  actions.createPostAction.mockRejectedValueOnce(new Error('Synthetic lost response'))
    .mockResolvedValueOnce({ ok: true, postId: 7, message: 'Existing post found' })
    .mockResolvedValueOnce({ ok: true, postId: 8, message: 'New post saved' })
  render(<Frame><ComposeForm canPublish claudeReady={false} /></Frame>)
  const input = screen.getByLabelText('본문') as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: 'My composition' } })
  await act(async () => { fireEvent.submit(input.closest('form')!) })
  const first = actions.createPostAction.mock.calls[0][1] as FormData
  expect(first.get('request_id')).toMatch(/^[0-9a-f-]{36}$/)
  expect(input.value).toBe('My composition')
  await act(async () => { fireEvent.submit(input.closest('form')!) })
  expect((actions.createPostAction.mock.calls[1][1] as FormData).get('request_id')).toBe(first.get('request_id'))
  expect(input.value).toBe('')
  fireEvent.change(input, { target: { value: 'New intentional composition' } })
  await act(async () => { fireEvent.submit(input.closest('form')!) })
  expect((actions.createPostAction.mock.calls[2][1] as FormData).get('request_id')).not.toBe(first.get('request_id'))
})

it('keeps an action notice after the source child unmounts and navigation content changes until dismissed', () => {
  function Source({ done }: { done: () => void }) {
    const { notify } = useActionNotice()
    return <button onClick={() => { notify({ ok: true, message: 'Approved', postId: 7 }); done() }}>Approve</button>
  }
  function Page() {
    const [visible, setVisible] = useState(true)
    return visible ? <Source done={() => setVisible(false)} /> : <p>Next page</p>
  }
  const view = render(<Frame><Page /></Frame>)
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
  view.rerender(<Frame><p>Another client page</p></Frame>)
  expect(screen.getByText('Approved')).toBeDefined()
  expect(screen.getByRole('link', { name: '게시물 #7 확인' }).getAttribute('href')).toBe('/posts?post=7#post-7')
  fireEvent.click(screen.getByRole('button', { name: '작업 결과 닫기' }))
  expect(screen.queryByText('Approved')).toBeNull()
})

it('retains editor values and captured revision across refresh, save failure, and network failure', async () => {
  actions.updatePostAction.mockResolvedValueOnce({ ok: false, message: 'Revision changed' }).mockRejectedValueOnce(new Error('offline'))
  const onDone = vi.fn()
  const view = render(<Frame><PostEditor post={post} onDone={onDone} /></Frame>)
  expect((screen.getByLabelText('예약 시각 (KST, 선택)') as HTMLInputElement).value).toBe('')
  fireEvent.change(screen.getByLabelText('본문'), { target: { value: 'My dirty text' } })
  fireEvent.change(screen.getByLabelText('토픽 태그'), { target: { value: 'edited' } })
  fireEvent.change(screen.getByLabelText('링크 첨부'), { target: { value: 'https://example.invalid/edited' } })
  fireEvent.change(screen.getByLabelText('예약 시각 (KST, 선택)'), { target: { value: '2099-01-02T09:30' } })
  view.rerender(<Frame><PostEditor post={{ ...post, text: 'New server text', content_revision: 4 }} onDone={onDone} /></Frame>)
  await act(async () => fireEvent.submit(screen.getByLabelText('본문').closest('form')!))
  const submitted = actions.updatePostAction.mock.calls[0][1] as FormData
  expect(Object.fromEntries(submitted)).toEqual({ id: '7', revision: '3', text: 'My dirty text', topic_tag: 'edited', link_attachment: 'https://example.invalid/edited', scheduled_at: '2099-01-02T09:30' })
  await act(async () => fireEvent.submit(screen.getByLabelText('본문').closest('form')!))
  expect((screen.getByLabelText('본문') as HTMLTextAreaElement).value).toBe('My dirty text')
  expect((screen.getByLabelText('토픽 태그') as HTMLInputElement).value).toBe('edited')
  expect((screen.getByLabelText('링크 첨부') as HTMLInputElement).value).toBe('https://example.invalid/edited')
  expect((screen.getByLabelText('예약 시각 (KST, 선택)') as HTMLInputElement).value).toBe('2099-01-02T09:30')
  expect(onDone).not.toHaveBeenCalled()
})

it('saves a direct reply as a pending draft and links the returned post without publishing', async () => {
  replies.writeReplyAction.mockResolvedValue({ ok: true, message: 'Saved pending reply', postId: 88 })
  const props: ReplyCardProps = {
    id: 12, author: 'reader', text: 'Original comment', permalink: null, status: 'new',
    isSpam: false, spamScore: null, spamReason: null, hidden: false, timeLabel: 'now',
    rootText: 'Original root', rootPostId: 7, draftText: null, draftStatusLabel: null,
    draftStatus: null, draftPostId: null, draftRevision: null, own: false, claudeReady: false, canCallApi: false,
  }
  render(<Frame><ReplyCard {...props} /></Frame>)
  expect(screen.getByText('Original comment')).toBeDefined()
  expect(screen.getByText('내 글: Original root')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: '직접 답글 작성' }))
  fireEvent.change(screen.getByLabelText('직접 쓸 답글'), { target: { value: 'My reply' } })
  await act(async () => fireEvent.submit(screen.getByLabelText('직접 쓸 답글').closest('form')!))
  expect(Object.fromEntries(replies.writeReplyAction.mock.calls[0][1] as FormData)).toEqual({ reply_id: '12', text: 'My reply', reply_text: 'Original comment', draft_id: '', revision: '' })
  expect(screen.getByRole('link', { name: '게시물 #88 확인' }).getAttribute('href')).toBe('/reply-queue?post=88#post-88')
  expect(screen.queryByLabelText('직접 쓸 답글')).toBeNull()
  expect(actions.publishNowAction).not.toHaveBeenCalled()
})

it('requires human confirmation to link recovery and never calls publish', async () => {
  actions.recoverPublicationAction.mockResolvedValue({ ok: true, message: 'Linked publication', postId: 7 })
  const source = { ...post, publication_uncertain: 1, status: 'failed' as const }
  render(<Frame><table><tbody><PostRow post={source} media={[]} postId={7} status="failed" contentRevision={3} generationRunning={false} publicationUncertain canPublish hasMediaId={false} claudeReady={false} columnCount={2}><td>Record</td></PostRow></tbody></table></Frame>)
  expect(screen.getByText('Original text')).toBeDefined()
  expect(screen.getByText(/찾지 못했으면 재게시하지 마세요/)).toBeDefined()
  expect(screen.queryByRole('button', { name: '게시' })).toBeNull()
  const identifier = screen.getByLabelText('내 Threads 게시물 URL 또는 숫자 미디어 ID')
  fireEvent.change(identifier, { target: { value: '1234567890' } })
  expect((screen.getByRole('button', { name: '게시 기록 연결' }) as HTMLButtonElement).disabled).toBe(true)
  await act(async () => fireEvent.submit(identifier.closest('form')!))
  expect(actions.recoverPublicationAction).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText('Threads에서 본문·첨부가 같은 게시물임을 확인했습니다'))
  await act(async () => fireEvent.submit(identifier.closest('form')!))
  expect(Object.fromEntries(actions.recoverPublicationAction.mock.calls[0][1] as FormData)).toEqual({ id: '7', revision: '3', identifier: '1234567890', confirmed: 'on' })
  expect(actions.publishNowAction).not.toHaveBeenCalled()
  expect(actions.approveAction).not.toHaveBeenCalled()
})

it('does not label a cancelled local draft as sent when the comment was answered externally', () => {
  const props: ReplyCardProps = {
    id: 12, author: 'reader', text: 'Original comment', permalink: null, status: 'responded',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now',
    rootText: 'Original root', rootPostId: 7, draftText: 'Unsent cancelled text', draftStatusLabel: '거절',
    draftStatus: 'rejected', draftPostId: 8, draftRevision: 1, own: false, claudeReady: false, canCallApi: false,
  }
  render(<Frame><ReplyCard {...props} /></Frame>)
  expect(screen.getByText(/취소된 답글 초안/)).toBeDefined()
  expect(screen.getByText(/게시 완료됐다는 의미는 아닙니다/)).toBeDefined()
  expect(screen.queryByRole('link', { name: '보낸 답글 기록' })).toBeNull()
  expect(screen.getByRole('link', { name: '답글 초안 확인' })).toBeDefined()
})

it('opens the comment itself and records the heart in one click, with a way back', async () => {
  replies.setLikedAction.mockResolvedValue({ ok: true, message: 'Recorded' })
  const props: ReplyCardProps = {
    id: 21, author: 'reader', text: 'Nice post', permalink: 'https://threads.example/c21', status: 'responded',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: null, draftStatusLabel: null, draftStatus: null, draftPostId: null, draftRevision: null,
    own: false, claudeReady: false, canCallApi: true, likeEligible: true, liked: false,
    followUps: [{ id: 22, author: 'reader', text: 'Thanks', replyTo: 'me', timeLabel: 'now', openHref: 'https://threads.example/c22',
      liked: false, likeEligible: true, cautionReason: null, isSpam: false, hidden: false, depth: 3 }],
  }
  const { rerender } = render(<Frame><ReplyCard {...props} /></Frame>)
  const links = screen.getAllByRole('link', { name: '하트 누르러 가기' })
  expect(links.map(a => [a.getAttribute('href'), a.getAttribute('target')])).toEqual([
    ['https://threads.example/c21', '_blank'], ['https://threads.example/c22', '_blank'],
  ])
  // 같은 곳을 여는 'Threads에서 열기' 는 따로 두지 않는다
  expect(screen.queryByRole('link', { name: 'Threads에서 열기' })).toBeNull()
  await act(async () => { fireEvent.click(links[0]) })
  expect(replies.setLikedAction).toHaveBeenCalledExactlyOnceWith(21, true)

  rerender(<Frame><ReplyCard {...props} liked /></Frame>)
  expect(screen.getByRole('button', { name: '하트 눌렀음' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('link', { name: 'Threads에서 열기' }).getAttribute('href')).toBe('https://threads.example/c21')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '하트 눌렀음' })) })
  expect(replies.setLikedAction).toHaveBeenLastCalledWith(21, false)
})
