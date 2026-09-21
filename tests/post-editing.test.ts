import { expect, it } from 'vitest'
import { updatePostAction, withdrawApprovalAction } from '../src/app/posts/actions'
import { createDraft } from '../src/lib/services/composer'
import { getPost } from '../src/lib/services/queue'
import { db } from './setup'

function draft() {
  const result = createDraft({ text: 'Original' }, { forceStatus: 'approved' })
  if (!result.ok) throw new Error(result.error)
  return result.id
}
function edit(id: number, schedule?: string) {
  const form = new FormData()
  form.set('id', String(id))
  form.set('revision', '0')
  form.set('text', 'Edited')
  if (schedule !== undefined) form.set('scheduled_at', schedule)
  return form
}

it('saves a future KST reservation and requires reapproval with a new revision', async () => {
  const id = draft()
  const form = edit(id, '2026-01-16T09:30')
  expect(await updatePostAction(null, form)).toMatchObject({ ok: true, postId: id })
  expect(getPost(id)).toMatchObject({ text: 'Edited', status: 'pending', content_revision: 1, scheduled_at: '2026-01-16T00:30:00.000Z' })
  expect(await updatePostAction(null, form)).toMatchObject({ ok: false })
})

it.each(['2025-12-01T12:00', '2026-02-30T12:00', '2026-01-16T09:30Z', 'invalid'])(
  'rejects invalid reservations without changing the approved draft: %s', async (schedule) => {
    const id = draft()
    expect(await updatePostAction(null, edit(id, schedule))).toMatchObject({ ok: false })
    expect(getPost(id)).toMatchObject({ text: 'Original', status: 'approved', content_revision: 0 })
  })

it.each([undefined, ''])('distinguishes an omitted reservation from explicit clearing: %s', async (schedule) => {
  const id = draft()
  db.prepare("UPDATE posts SET scheduled_at='2026-01-16T00:00:00Z' WHERE id=?").run(id)
  expect(await updatePostAction(null, edit(id, schedule))).toMatchObject({ ok: true })
  expect(getPost(id)?.scheduled_at).toBe(schedule === '' ? null : '2026-01-16T00:00:00Z')
})

it('withdraws approval and rejects stale or uncertain mutations', async () => {
  const id = draft()
  expect(await withdrawApprovalAction(id, 0)).toMatchObject({ ok: true, postId: id })
  expect(getPost(id)).toMatchObject({ status: 'pending', content_revision: 1 })
  expect(await withdrawApprovalAction(id, 0)).toMatchObject({ ok: false })
  db.prepare("UPDATE posts SET status='approved',publication_uncertain=1 WHERE id=?").run(id)
  expect(await withdrawApprovalAction(id, 1)).toMatchObject({ ok: false })
  const form = edit(id)
  form.set('revision', '1')
  expect(await updatePostAction(null, form)).toMatchObject({ ok: false })
  expect(getPost(id)?.publication_uncertain).toBe(1)
})
