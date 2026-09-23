// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { QueueCard } from '../src/app/queue/queue-card'
import { ActionNoticeProvider } from '../src/components/action-notice'
import { createDraft } from '../src/lib/services/composer'
import { getPost } from '../src/lib/services/queue'
import { db } from './setup'

vi.mock('../src/app/queue/actions', () => ({ regenerateAction: vi.fn() }))
afterEach(cleanup)

it.each((['ai', 'mock'] as const).flatMap((generatedBy) => [false, true].map((rewrite) => ({ generatedBy, rewrite }))))(
  'renders reloaded metadata after a real editor save: $generatedBy, rewrite=$rewrite', async ({ generatedBy, rewrite }) => {
    const created = createDraft({ text: 'Original', generated_by: generatedBy }, { forceStatus: 'pending' })
    if (!created.ok) throw new Error(created.error)
    db.prepare("UPDATE posts SET point='Original point',angle='question',voice='chat' WHERE id=?").run(created.id)
    const card = () => <ActionNoticeProvider><QueueCard post={getPost(created.id)!} media={[]} canPublish={false} scheduledLabel="Scheduled" /></ActionNoticeProvider>
    const view = render(card())
    expect(screen.getByText(/Original point/)).toBeDefined()
    expect(screen.getByText('질문', { selector: 'span' })).toBeDefined()
    expect(screen.getByText('친구한테 말하듯', { selector: 'span' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: '수정' }))
    if (rewrite) fireEvent.change(screen.getByLabelText('본문'), { target: { value: 'Manual rewrite' } })
    fireEvent.change(screen.getByLabelText('예약 시각 (KST, 선택)'), { target: { value: '2026-01-16T09:30' } })
    await act(async () => { fireEvent.submit(screen.getByLabelText('본문').closest('form')!) })
    expect(getPost(created.id)).toMatchObject({ status: 'pending', content_revision: 1, scheduled_at: '2026-01-16T00:30:00.000Z' })
    view.rerender(card())

    expect(screen.getByText(rewrite ? 'Manual rewrite' : 'Original', { selector: 'p' })).toBeDefined()
    expect(Boolean(screen.queryByText(/Original point/))).toBe(!rewrite)
    expect(Boolean(screen.queryByText('질문', { selector: 'span' }))).toBe(!rewrite)
    // The voice selector still contains the same label even when its badge is gone.
    expect(Boolean(screen.queryByText('친구한테 말하듯', { selector: 'span' }))).toBe(!rewrite)
    expect(Boolean(screen.queryByText('목업 문장입니다'))).toBe(!rewrite && generatedBy === 'mock')
  },
)
