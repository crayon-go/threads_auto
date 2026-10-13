import { expect, it } from 'vitest'
import { generationHistoryDetail, listGenerationHistory } from '../src/lib/services/generation-history'
import { historyDateRange, pageNumber } from '../src/lib/services/history-filters'
import { generationQuality } from '../src/lib/services/generation-quality'
import { rememberBatchPosts } from '../src/lib/services/batch-membership'
import { db } from './setup'

function batch(fields: { made?: number; failed?: number; cancelled?: number; finished?: boolean; at?: string } = {}) {
  return Number(db.prepare(`INSERT INTO candidate_batches(requested,made,failed,cancelled_count,created_at,finished_at,dismissed_at)
    VALUES (3,?,?,?,?,?,'dismissed')`).run(fields.made ?? 3, fields.failed ?? 0, fields.cancelled ?? 0,
    fields.at ?? '2026-10-13T00:00:00Z', fields.finished === false ? null : '2026-10-13T01:00:00Z').lastInsertRowid)
}

it('includes dismissed batches, separates partial failure/cancellation, and never mutates history on reads', () => {
  const complete = batch()
  const partial = batch({ made: 2, failed: 1 })
  const failed = batch({ made: 0, failed: 3 })
  const cancelled = batch({ made: 1, cancelled: 2 })
  const running = batch({ made: 0, finished: false, at: '2020-01-01T00:00:00Z' })
  const before = db.prepare('SELECT total_changes() AS n').get()
  expect(listGenerationHistory().total).toBe(5)
  for (const [status, id] of [['completed',complete], ['partial',partial], ['failed',failed], ['cancelled',cancelled], ['running',running]] as const) {
    expect(listGenerationHistory({ status }).rows.map(row => row.id)).toEqual([id])
  }
  generationHistoryDetail(complete)
  expect(db.prepare('SELECT total_changes() AS n').get()).toEqual(before)
  expect(db.prepare('SELECT finished_at FROM candidate_batches WHERE id=?').get(running)).toEqual({ finished_at: null })
})

it('filters inclusive Korean dates chronologically across timestamp formats', () => {
  batch({ at: '2026-10-12T14:59:59Z' })
  const first = batch({ at: '2026-10-13T00:00:00+0900' })
  const last = batch({ at: '2026-10-13T23:59:59+09:00' })
  batch({ at: '2026-10-13 15:00:00' })
  const range = historyDateRange('2026-10-13','2026-10-13')
  expect(range).toEqual({ from: '2026-10-12T15:00:00.000Z', to: '2026-10-13T15:00:00.000Z' })
  expect(listGenerationHistory(range).rows.map(row => row.id)).toEqual([last, first])
  expect(historyDateRange('2026-02-30')).toHaveProperty('error')
  expect(historyDateRange('2026-10-14','2026-10-13')).toHaveProperty('error')
})

it('paginates all batches and all calls, and retains missing-post links without inventing usage', () => {
  for (let i = 0; i < 24; i++) batch()
  const id = batch()
  expect(listGenerationHistory({ page: 999 })).toMatchObject({ total: 25, page: 2, pages: 2 })
  expect(listGenerationHistory({ page: 2 }).rows).toHaveLength(5)
  expect(pageNumber('-2')).toBe(1)
  expect(pageNumber('9007199254740992')).toBe(1)
  const postId = Number(db.prepare("INSERT INTO posts(type,status,text,candidate_batch) VALUES ('post','pending','원문',?)").run(id).lastInsertRowid)
  rememberBatchPosts(id)
  for (let i = 0; i < 26; i++) db.prepare("INSERT INTO ai_calls(batch_id,post_id,task,model,started_at,status) VALUES (?,?,'write_post','opus','2026-10-13T00:00:00Z','unknown')").run(id,postId)
  db.prepare('DELETE FROM posts WHERE id=?').run(postId)
  const detail = generationHistoryDetail(id, 2)!
  expect(detail).toMatchObject({ page: 2, pages: 2, usage: { calls: 26, unrecorded: 26 } })
  expect(detail.calls).toHaveLength(1)
  expect(detail.calls[0]).toMatchObject({ post_id: postId, existing_post_id: null, input_tokens: null })
  expect(detail.links).toEqual([expect.objectContaining({ id: postId, status: null })])
})

it('counts observed selections and repeat writing without counting reviewers or inventing editing rates', () => {
  db.prepare("INSERT INTO style_choices(post_id,style_id,outcome,point,at) VALUES (10,1,'chosen','선택한 소재','2026-10-13T00:00:00Z')").run()
  db.prepare("INSERT INTO style_choices(post_id,style_id,outcome,point,at) VALUES (10,1,'chosen','선택한 소재','2026-10-13T00:00:00Z')").run()
  for (const task of ['write_post','write_post_styles','review_post_calculations']) db.prepare("INSERT INTO ai_calls(post_id,task,model,started_at,status) VALUES (10,?,'opus','2026-10-13T00:00:00Z','success')").run(task)
  expect(generationQuality(historyDateRange('2026-10-13','2026-10-13'))).toMatchObject({ chosen: 1, repeatedPosts: 1, extraWrites: 1, styles: [{ count: 1, name: expect.any(String) }] })
})
