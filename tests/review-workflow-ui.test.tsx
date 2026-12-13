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
  deleteAction: vi.fn(), publishNowAction: vi.fn(), cancelPublishAction: vi.fn(), withdrawApprovalAction: vi.fn(),
  recoverPublicationAction: vi.fn(), approveAction: vi.fn(), rejectAction: vi.fn(),
}))
const replies = vi.hoisted(() => ({
  writeReplyAction: vi.fn(), draftNow: vi.fn(), ignore: vi.fn(), reset: vi.fn(),
  setSpam: vi.fn(), toggleHide: vi.fn(), setCautionAction: vi.fn(),
}))
vi.mock('../src/app/posts/actions', () => actions)
vi.mock('../src/app/replies/actions', () => replies)
const queueActions = vi.hoisted(() => ({ generateSelfThreadAction: vi.fn(), suggestTagAction: vi.fn(), regenerateAction: vi.fn(), approveVariantAction: vi.fn(), deleteVariantAction: vi.fn() }))
vi.mock('../src/app/queue/actions', () => queueActions)

beforeEach(() => {
  for (const action of [...Object.values(actions), ...Object.values(replies)]) action.mockReset()
})
afterEach(cleanup)

const post: PostData = {
  id: 7, type: 'post', status: 'pending', text: 'Original text', media_type: 'TEXT',
  topic_tag: 'original', link_attachment: 'https://example.invalid/original',
  reply_to_threads_id: null, parent_post_id: null, threads_container_id: null,
  threads_media_id: null, permalink: null, threads_removed_at: null, scheduled_at: '2020-01-01T00:00:00Z',
  published_at: null, attempt_count: 0, error: null, angle: null, voice: null,
  point: null, generated_by: null, reject_reason: null, content_revision: 3,
  generation_token: null, generation_started_at: null, container_fingerprint: null,
  publish_requested_at: null, publish_request_revision: null, publish_error: null, publish_started_at: null, candidate_batch: null, topic_group: null, style_id: null,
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

it('always offers to open each comment and follow-up on Threads, with no heart buttons', () => {
  const props: ReplyCardProps = {
    id: 21, author: 'reader', text: 'Nice post', permalink: 'https://threads.example/c21', status: 'responded',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: null, draftStatusLabel: null, draftStatus: null, draftPostId: null, draftRevision: null,
    own: false, claudeReady: false, canCallApi: true,
    followUps: [{ id: 22, author: 'reader', text: 'Thanks', replyTo: 'me', timeLabel: 'now', openHref: 'https://threads.example/c22',
      cautionReason: null, isSpam: false, hidden: false, depth: 3 }],
  }
  render(<Frame><ReplyCard {...props} /></Frame>)
  const links = screen.getAllByRole('link', { name: 'Threads에서 열기' })
  expect(links.map(a => [a.getAttribute('href'), a.getAttribute('target')])).toEqual([
    ['https://threads.example/c21', '_blank'], ['https://threads.example/c22', '_blank'],
  ])
  expect(screen.queryByText(/하트/)).toBeNull()
})

it('keeps a published reply visible as a 게시됨 button that opens it on Threads', () => {
  const props: ReplyCardProps = {
    id: 31, author: 'reader', text: 'Nice post', permalink: 'https://threads.example/c31', status: 'responded',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: 'Thank you', draftStatusLabel: '게시됨', draftStatus: 'published', draftPostId: 90, draftRevision: 2,
    draftPermalink: 'https://threads.example/my-answer', own: false, claudeReady: false, canCallApi: true,
  }
  const { rerender } = render(<Frame><ReplyCard {...props} /></Frame>)
  const link = screen.getByRole('link', { name: '게시됨' })
  expect([link.getAttribute('href'), link.getAttribute('target')]).toEqual(['https://threads.example/my-answer', '_blank'])
  expect(screen.queryByRole('button', { name: '승인하고 게시' })).toBeNull()
  // 주소를 아직 못 받았으면 댓글을 연다
  rerender(<Frame><ReplyCard {...props} draftPermalink={null} /></Frame>)
  expect(screen.getByRole('link', { name: '게시됨' }).getAttribute('href')).toBe('https://threads.example/c31')
  rerender(<Frame><ReplyCard {...props} draftStatus="pending" status="drafted" /></Frame>)
  expect(screen.queryByRole('link', { name: '게시됨' })).toBeNull()
})

it('shows the photo a comment came with and offers a draft for a photo-only comment', () => {
  const props: ReplyCardProps = {
    id: 41, author: 'reader', text: null, permalink: 'https://threads.example/c41', status: 'new',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: null, draftStatusLabel: null, draftStatus: null, draftPostId: null, draftRevision: null,
    own: false, claudeReady: true, canCallApi: true, mediaType: 'IMAGE', mediaUrl: 'https://scontent.cdninstagram.com/p.jpg',
  }
  const { rerender } = render(<Frame><ReplyCard {...props} /></Frame>)
  expect(screen.getByRole('img', { name: '댓글에 단 사진' }).getAttribute('src')).toBe('https://scontent.cdninstagram.com/p.jpg')
  expect(screen.queryByText('본문 없음')).toBeNull()
  expect(screen.getByRole('button', { name: '답글 초안' })).toBeDefined()
  // 글도 사진도 없으면 여전히 본문 없음이다
  rerender(<Frame><ReplyCard {...props} mediaType="TEXT_POST" mediaUrl={null} /></Frame>)
  expect(screen.queryByRole('img', { name: '댓글에 단 사진' })).toBeNull()
  expect(screen.queryByRole('button', { name: '답글 초안' })).toBeNull()
})

it('shows where a card is in the server queues without blocking other cards', () => {
  const props: ReplyCardProps = {
    id: 51, author: 'reader', text: 'Question?', permalink: 'https://threads.example/c51', status: 'new',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: null, draftStatusLabel: null, draftStatus: null, draftPostId: null, draftRevision: null,
    own: false, claudeReady: true, canCallApi: true,
  }
  const { rerender } = render(<Frame><ReplyCard {...props} draftQueuePosition={2} /></Frame>)
  expect(screen.getByRole('button', { name: /초안 대기 2번째/ }).hasAttribute('disabled')).toBe(true)
  rerender(<Frame><ReplyCard {...props} draftQueuePosition={0} /></Frame>)
  expect(screen.getByRole('button', { name: /초안 만드는 중/ })).toBeDefined()
  rerender(<Frame><ReplyCard {...props} draftNote="스팸 여부를 판정하지 못해 초안을 만들지 않았습니다" /></Frame>)
  expect(screen.getByText(/마지막 초안 요청: 스팸 여부를/)).toBeDefined()

  const drafted = { ...props, status: 'drafted', draftText: 'Answer', draftStatus: 'approved', draftPostId: 90, draftRevision: 1 }
  const at = new Date(Date.now() + 3 * 60_000 + 12_000).toISOString()
  rerender(<Frame><ReplyCard {...drafted} publishEta={{ at, exact: true, started: false, ahead: 0 }} /></Frame>)
  expect(screen.getByRole('button', { name: /3:12 뒤 게시/ })).toBeDefined()
  expect(screen.queryByRole('button', { name: '승인하고 게시' })).toBeNull()
  expect(screen.getByRole('button', { name: '답글 고치기' }).hasAttribute('disabled')).toBe(true)
  // 뒤에 밀린 것은 시각 대신 앞에 몇 개인지
  rerender(<Frame><ReplyCard {...drafted} publishEta={{ at, exact: false, started: false, ahead: 2 }} /></Frame>)
  expect(screen.getByRole('button', { name: /게시 대기 \(앞에 2개\)/ })).toBeDefined()
  expect(screen.queryByText(/뒤 게시/)).toBeNull()
  rerender(<Frame><ReplyCard {...drafted} publishEta={{ at: null, exact: false, started: true, ahead: 0 }} /></Frame>)
  expect(screen.getByText('게시 중…')).toBeDefined()
  expect(screen.queryByRole('button', { name: /게시를 취소/ })).toBeNull()
  rerender(<Frame><ReplyCard {...drafted} publishEta={null} publishError="Synthetic rate limit" /></Frame>)
  expect(screen.getByText('게시하지 못했습니다')).toBeDefined()
  expect(screen.getByRole('button', { name: '승인하고 게시' }).hasAttribute('disabled')).toBe(false)
})

it('marks a follow greeting and links to the person\'s profile to follow back by hand', () => {
  const props: ReplyCardProps = {
    id: 61, author: 'agoodday_seoul', text: '스하리 완료요!', permalink: 'https://threads.example/c61', status: 'new',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: null, draftStatusLabel: null, draftStatus: null, draftPostId: null, draftRevision: null,
    own: false, claudeReady: true, canCallApi: true,
  }
  const { rerender } = render(<Frame><ReplyCard {...props} /></Frame>)
  expect(screen.getByText('맞팔 인사')).toBeDefined()
  const link = screen.getByRole('link', { name: '프로필 가기' })
  expect([link.getAttribute('href'), link.getAttribute('target')]).toEqual(['https://www.threads.com/@agoodday_seoul', '_blank'])
  rerender(<Frame><ReplyCard {...props} text="좋은 글이에요" /></Frame>)
  expect(screen.queryByRole('link', { name: '프로필 가기' })).toBeNull()
})

it('shows how many times the person has commented, or that it is their first time', () => {
  const props: ReplyCardProps = {
    id: 71, author: 'regular', text: 'Again!', permalink: null, status: 'new',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: null, draftStatusLabel: null, draftStatus: null, draftPostId: null, draftRevision: null,
    own: false, claudeReady: true, canCallApi: true, authorComments: 4,
  }
  const { rerender } = render(<Frame><ReplyCard {...props} /></Frame>)
  expect(screen.getByText('내 글에 댓글 4번')).toBeDefined()
  rerender(<Frame><ReplyCard {...props} authorComments={1} /></Frame>)
  expect(screen.getByText('첫 댓글')).toBeDefined()
})

it('cancels a waiting reply from its countdown button', async () => {
  actions.cancelPublishAction.mockResolvedValue({ ok: true, message: '게시를 취소했습니다. 승인 대기로 돌아갔습니다.' })
  const props: ReplyCardProps = {
    id: 81, author: 'reader', text: 'Hi', permalink: null, status: 'drafted',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: 'Answer', draftStatusLabel: null, draftStatus: 'approved', draftPostId: 95, draftRevision: 1,
    own: false, claudeReady: true, canCallApi: true,
    publishEta: { at: new Date(Date.now() + 90_000).toISOString(), exact: false, started: false, ahead: 1 },
  }
  render(<Frame><ReplyCard {...props} /></Frame>)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /게시를 취소/ })) })
  expect(actions.cancelPublishAction).toHaveBeenCalledExactlyOnceWith(95)
})

it('counts the next reply down second by second and shows it publishing after 0:01', async () => {
  const props: ReplyCardProps = {
    id: 91, author: 'reader', text: 'Hi', permalink: null, status: 'drafted',
    isSpam: false, spamScore: 0, spamReason: null, hidden: false, timeLabel: 'now', rootText: null, rootPostId: 7,
    draftText: 'Answer', draftStatusLabel: null, draftStatus: 'approved', draftPostId: 96, draftRevision: 1,
    own: false, claudeReady: true, canCallApi: true,
    publishEta: { at: new Date(Date.now() + 3 * 60_000 + 12_000).toISOString(), exact: true, started: false, ahead: 0 },
  }
  render(<Frame><ReplyCard {...props} /></Frame>)
  expect(screen.getByText('3:12 뒤 게시')).toBeDefined()
  await act(async () => { vi.advanceTimersByTime(1_000) })
  expect(screen.getByText('3:11 뒤 게시')).toBeDefined()
  await act(async () => { vi.advanceTimersByTime(1_000) })
  expect(screen.getByText('3:10 뒤 게시')).toBeDefined()
  await act(async () => { vi.advanceTimersByTime(3 * 60_000 + 9_000) })
  expect(screen.getByText('0:01 뒤 게시')).toBeDefined()
  await act(async () => { vi.advanceTimersByTime(1_000) })
  expect(screen.getByText('게시 중…')).toBeDefined()
  expect(screen.queryByRole('button', { name: /게시를 취소/ })).toBeNull()
})

it('shows a style variant compactly with approve-this-style instead of plain approve', async () => {
  const { QueueCard } = await import('../src/app/queue/queue-card')
  queueActions.approveVariantAction.mockResolvedValue({ ok: true, message: '승인했습니다.' })
  render(<Frame><QueueCard post={{ ...post, id: 70, topic_group: 69, style_id: 3 }} media={[]} canPublish scheduledLabel="예약 시각 없음"
    variant={{ styleName: '혼잣말 메모', styleDescription: '짧게 끊어 쓴다', ready: true }} /></Frame>)
  expect(screen.getByText('혼잣말 메모')).toBeDefined()
  expect(screen.getAllByRole('button', { name: '승인' })).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: '바로 게시' })).toHaveLength(1)
  expect([screen.getByRole('button', { name: '수정' }).textContent, screen.getByRole('button', { name: '삭제' }).textContent]).toEqual(['', ''])
  // 스타일 글에는 다시 생성·말투·기록 링크·상태 같은 부가 표시를 두지 않는다
  expect(screen.queryByRole('button', { name: /다시 생성/ })).toBeNull()
  expect(screen.queryByLabelText('다시 생성할 때 쓸 말투')).toBeNull()
  expect(screen.queryByText(/기록$/)).toBeNull()
  expect(screen.queryByText('승인 대기')).toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '승인' })) })
  expect(queueActions.approveVariantAction).toHaveBeenCalledExactlyOnceWith(70, false)
})

it('hides a deleted style card at once, says nothing on success, and brings it back with the reason on failure', async () => {
  const { QueueCard } = await import('../src/app/queue/queue-card')
  let finish!: (r: { ok: boolean; message: string }) => void
  queueActions.deleteVariantAction.mockImplementationOnce(() => new Promise((res) => { finish = res }))
  const props = { post: { ...post, id: 72, topic_group: 69, style_id: 3 }, media: [], canPublish: true, scheduledLabel: '',
    variant: { styleName: '반전 한 줄', styleDescription: null, ready: true } }
  const { unmount } = render(<Frame><QueueCard {...props} /></Frame>)
  fireEvent.click(screen.getByRole('button', { name: '삭제' }))
  await act(async () => { fireEvent.submit(screen.getByLabelText('삭제 사유 (선택)').closest('form')!) })
  // 서버 응답을 기다리지 않고 바로 사라진다
  expect(screen.queryByText('반전 한 줄')).toBeNull()
  await act(async () => { finish({ ok: true, message: '삭제했습니다.' }) })
  expect(screen.queryByText('삭제했습니다.')).toBeNull()
  unmount()

  queueActions.deleteVariantAction.mockResolvedValueOnce({ ok: false, message: '지울 수 없는 상태입니다.' })
  render(<Frame><QueueCard {...props} /></Frame>)
  fireEvent.click(screen.getByRole('button', { name: '삭제' }))
  await act(async () => { fireEvent.submit(screen.getByLabelText('삭제 사유 (선택)').closest('form')!) })
  expect(screen.getByText('반전 한 줄')).toBeDefined()
  expect(screen.getAllByText('지울 수 없는 상태입니다.').length).toBeGreaterThan(0)
})

it('starts a rewrite without waiting, shows it as generating from the server mark, and only reports failures', async () => {
  const { QueueCard } = await import('../src/app/queue/queue-card')
  queueActions.regenerateAction.mockReset().mockResolvedValueOnce({ ok: true, message: '본문을 다시 쓰고 있습니다.' })
  const props = { post, media: [], canPublish: true, scheduledLabel: '' }
  const view = render(<Frame><QueueCard {...props} /></Frame>)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '다시 생성' })) })
  expect(queueActions.regenerateAction).toHaveBeenCalledExactlyOnceWith(7, { voice: undefined, expectedRevision: 3 })
  expect(screen.queryByText('본문을 다시 쓰고 있습니다.')).toBeNull()

  // 서버가 다시 그리면 생성 표시가 남아 있는 동안 '생성 중' 이고 다른 버튼은 잠긴다
  const started = new Date(Date.now() - 12_000).toISOString()
  view.rerender(<Frame><QueueCard {...props} post={{ ...post, content_revision: 4, generation_token: 'synthetic', generation_started_at: started }} /></Frame>)
  expect(screen.getByRole('button', { name: /생성 중… 1[2-3]초/ })).toBeDefined()
  expect((screen.getByRole('button', { name: '승인' }) as HTMLButtonElement).disabled).toBe(true)
  view.rerender(<Frame><QueueCard {...props} post={{ ...post, content_revision: 5, error: '다시 생성하지 못했습니다: Synthetic overload' }} /></Frame>)
  expect(screen.getByText('다시 생성하지 못했습니다: Synthetic overload')).toBeDefined()
  expect(screen.getByRole('button', { name: '다시 생성' })).toBeDefined()

  queueActions.regenerateAction.mockResolvedValueOnce({ ok: false, message: '재생성 실패: 글이 변경됐습니다.' })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '다시 생성' })) })
  expect(screen.getAllByText('재생성 실패: 글이 변경됐습니다.').length).toBeGreaterThan(0)
})
