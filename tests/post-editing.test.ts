import { expect, it } from 'vitest'
import { updatePostAction, withdrawApprovalAction } from '../src/app/posts/actions'
import { approvePost, createDraft } from '../src/lib/services/composer'
import { anglePerformance, voicePerformance } from '../src/lib/services/metrics-collector'
import { getPost } from '../src/lib/services/queue'
import { db } from './setup'

function draft(generatedBy: 'ai' | 'mock' = 'ai') {
  const result = createDraft({ text: 'Original', generated_by: generatedBy }, { forceStatus: 'approved' })
  if (!result.ok) throw new Error(result.error)
  db.prepare("UPDATE posts SET point='Original point',angle='question',voice='chat' WHERE id=?").run(result.id)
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

it('preserves body-review warnings on schedule-only edits and clears them after a real rewrite', async () => {
  const id = draft()
  db.prepare("UPDATE posts SET generated_by='ai',error='검토 필요: 사실 확인' WHERE id=?").run(id)
  const schedule = edit(id, '2026-01-16T09:30')
  schedule.set('text', 'Original')
  expect(await updatePostAction(null, schedule)).toMatchObject({ ok: true })
  expect(getPost(id)).toMatchObject({ error: '검토 필요: 사실 확인', generated_by: 'ai' })
  const rewrite = edit(id)
  rewrite.set('revision', '1')
  expect(await updatePostAction(null, rewrite)).toMatchObject({ ok: true })
  expect(getPost(id)).toMatchObject({ text: 'Edited', error: null, generated_by: null })
})

it('saves a future KST reservation and requires reapproval with a new revision', async () => {
  const id = draft()
  const form = edit(id, '2026-01-16T09:30')
  expect(await updatePostAction(null, form)).toMatchObject({ ok: true, postId: id })
  expect(getPost(id)).toMatchObject({ text: 'Edited', status: 'pending', content_revision: 1, scheduled_at: '2026-01-16T00:30:00.000Z' })
  const saved = getPost(id)
  expect(await updatePostAction(null, form)).toMatchObject({ ok: false })
  expect(getPost(id)).toEqual(saved)
})

it.each(['2025-12-01T12:00', '2026-02-30T12:00', '2026-01-16T09:30Z', 'invalid'])(
  'rejects invalid reservations without changing the approved draft: %s', async (schedule) => {
    const id = draft()
    const before = getPost(id)
    expect(await updatePostAction(null, edit(id, schedule))).toMatchObject({ ok: false })
    expect(getPost(id)).toEqual(before)
  })

it.each([undefined, ''])('distinguishes an omitted reservation from explicit clearing: %s', async (schedule) => {
  const id = draft()
  db.prepare("UPDATE posts SET scheduled_at='2026-01-16T00:00:00Z' WHERE id=?").run(id)
  const form = edit(id, schedule)
  form.set('text', 'Original')
  expect(await updatePostAction(null, form)).toMatchObject({ ok: true })
  expect(getPost(id)?.scheduled_at).toBe(schedule === '' ? null : '2026-01-16T00:00:00Z')
  expect(getPost(id)).toMatchObject({ point: 'Original point', angle: 'question', voice: 'chat', generated_by: 'ai' })
})

it.each((['ai', 'mock'] as const).flatMap((generatedBy) => [false, true].map((rewrite) => ({ generatedBy, rewrite }))))(
  'updates body metadata only on a persisted rewrite: $generatedBy, rewrite=$rewrite', async ({ generatedBy, rewrite }) => {
    const id = draft(generatedBy)
    db.prepare(`UPDATE posts SET threads_container_id='old-container',container_fingerprint='old-fingerprint',
      error='Old error',publish_checked_at='2026-01-15T11:00:00Z',publish_dispatched_at='2026-01-15T11:00:00Z' WHERE id=?`).run(id)
    const form = edit(id, '2026-01-16T09:30')
    if (!rewrite) form.set('text', 'Original')
    expect(await updatePostAction(null, form)).toMatchObject({ ok: true, postId: id })
    const saved = getPost(id)!
    expect(saved).toMatchObject({
      text: rewrite ? 'Edited' : 'Original', status: 'pending', content_revision: 1,
      scheduled_at: '2026-01-16T00:30:00.000Z',
      point: rewrite ? null : 'Original point', angle: rewrite ? null : 'question',
      voice: rewrite ? null : 'chat', generated_by: rewrite ? null : generatedBy,
      threads_container_id: null, container_fingerprint: null, error: null,
      content_checked_at: '2026-01-15T12:00:00Z', publish_checked_at: null, publish_dispatched_at: null,
    })
    expect(approvePost(id, 1)).toMatchObject({ ok: rewrite || generatedBy !== 'mock' })
    if (!rewrite && generatedBy === 'mock') expect(getPost(id)).toEqual(saved)
  },
)

it('preserves metadata when action trimming leaves the persisted body identical', async () => {
  const id = draft('mock')
  const form = edit(id)
  form.set('text', '  Original\n')
  form.set('topic_tag', 'new-tag')
  form.set('link_attachment', 'https://example.invalid/new-link')
  expect(await updatePostAction(null, form)).toMatchObject({ ok: true })
  expect(getPost(id)).toMatchObject({ text: 'Original', topic_tag: 'new-tag', link_attachment: 'https://example.invalid/new-link',
    point: 'Original point', angle: 'question', voice: 'chat', generated_by: 'mock' })
  expect(approvePost(id, 1)).toMatchObject({ ok: false })
})

it('groups latest metrics for unchanged bodies and excludes manually rewritten bodies', async () => {
  const rewritten = draft()
  const unchanged = draft()
  expect(await updatePostAction(null, edit(rewritten))).toMatchObject({ ok: true })
  const form = edit(unchanged, '2026-01-16T09:30')
  form.set('text', 'Original')
  expect(await updatePostAction(null, form)).toMatchObject({ ok: true })
  // Simulate publication only in memory; never invoke a publisher or metrics collector.
  db.prepare("UPDATE posts SET status='published' WHERE id IN (?,?)").run(rewritten, unchanged)
  const metric = db.prepare('INSERT INTO post_metrics(post_id,taken_at,views,likes,replies) VALUES (?,?,?,?,?)')
  metric.run(rewritten, '2026-01-16T01:00:00Z', 900, 90, 9)
  metric.run(unchanged, '2026-01-16T01:00:00Z', 10, 1, 0)
  metric.run(unchanged, '2026-01-16T01:00:00Z', 100, 10, 2)
  expect(anglePerformance()).toEqual([{ angle: 'question', posts: 1, avgViews: 100, avgLikes: 10, avgReplies: 2 }])
  expect(voicePerformance()).toEqual([{ voice: 'chat', posts: 1, avgViews: 100, avgLikes: 10, avgReplies: 2 }])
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
