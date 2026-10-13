import { expect, it } from 'vitest'
import { createDraft, deleteDraft } from '../src/lib/services/composer'
import { savePostFeedback, feedbackForPosts, writingFeedback, listFeedback, updateFeedback, deleteFeedback, activeWritingFeedback } from '../src/lib/services/post-feedback'
import { db } from './setup'

it('keeps topic approval separate from expression feedback, with revision-protected original text', () => {
  const created = createDraft({ text: '기존 소재의 원문' }, { forceStatus: 'pending' })
  if (!created.ok) throw new Error(created.error)
  expect(savePostFeedback(created.id, 0, 'topic_like')).toMatchObject({ ok: true })
  expect(savePostFeedback(created.id, 0, 'expression_cliche', '마지막 다짐이 반복돼요')).toMatchObject({ ok: true })
  expect(savePostFeedback(created.id, 0, 'expression_awkward', '짧게 고쳐주세요')).toMatchObject({ ok: true })
  expect(db.prepare('SELECT COUNT(*) AS n FROM post_feedback').get()).toEqual({ n: 2 })
  expect(feedbackForPosts([created.id]).get(created.id)).toEqual({ topicLiked: true, expression: 'expression_awkward', note: '짧게 고쳐주세요' })
  expect(writingFeedback()).toEqual(['표현이 어색해요: 짧게 고쳐주세요'])
  expect(savePostFeedback(created.id, 99, 'expression_forced')).toMatchObject({ ok: false })
  expect(deleteDraft(created.id, 0)).toMatchObject({ ok: true })
  expect(db.prepare('SELECT original_text FROM post_feedback').all()).toEqual([{ original_text: '기존 소재의 원문' }, { original_text: '기존 소재의 원문' }])
})

it('updates and removes feedback after the post is deleted, and changes the actual writing guidance', () => {
  const created = createDraft({ text: '기억할 원문' }, { forceStatus: 'pending' })
  if (!created.ok) throw new Error(created.error)
  savePostFeedback(created.id, 0, 'expression_awkward', '이전 메모')
  deleteDraft(created.id, 0)
  const row = listFeedback().rows[0]
  expect(row).toMatchObject({ existing_post_id: null, original_text: '기억할 원문', active: true })
  expect(updateFeedback(row.id, row.revision, 'expression_forced', ' 새 메모 ')).toMatchObject({ ok: true })
  expect(writingFeedback()).toEqual(['억지스러워요: 새 메모'])
  expect(deleteFeedback(row.id, row.revision)).toMatchObject({ ok: false })
  expect(deleteFeedback(row.id, row.revision + 1)).toMatchObject({ ok: true })
  expect(writingFeedback()).toEqual([])
})

it('cancels topic preference independently and rejects stale edits even in the same second', () => {
  const created = createDraft({ text: '원문' }, { forceStatus: 'pending' })
  if (!created.ok) throw new Error(created.error)
  savePostFeedback(created.id, 0, 'topic_like')
  savePostFeedback(created.id, 0, 'expression_cliche')
  const rows = listFeedback().rows
  const topic = rows.find(row => row.scope === 'topic')!
  const expression = rows.find(row => row.scope === 'expression')!
  expect(deleteFeedback(topic.id, topic.revision)).toMatchObject({ ok: true })
  expect(feedbackForPosts([created.id]).get(created.id)?.topicLiked).toBe(false)
  expect(updateFeedback(expression.id, 0, 'expression_forced', '첫 수정')).toMatchObject({ ok: true, revision: 1 })
  expect(updateFeedback(expression.id, 0, 'expression_awkward', '덮어쓰기')).toMatchObject({ ok: false })
  savePostFeedback(created.id, 0, 'expression_awkward', '큐에서 새 의견')
  expect(deleteFeedback(expression.id, 1)).toMatchObject({ ok: false })
  expect(writingFeedback()).toEqual(['표현이 어색해요: 큐에서 새 의견'])
  expect(db.prepare('SELECT text,content_revision,status FROM posts WHERE id=?').get(created.id)).toEqual({ text: '원문', content_revision: 0, status: 'pending' })
})

it('uses literal text search, paginates, and identifies the twelve active expression records', () => {
  for (let i = 0; i < 22; i++) {
    const created = createDraft({ text: `원문 ${i}` }, { forceStatus: 'pending' })
    if (!created.ok) throw new Error(created.error)
    savePostFeedback(created.id, 0, 'expression_cliche', i === 0 ? '100% 표현' : `메모 ${i}`)
  }
  expect(listFeedback({ q: '%' }).rows).toHaveLength(1)
  expect(listFeedback({ page: 99 })).toMatchObject({ page: 2, pages: 2, total: 22 })
  expect(listFeedback({ page: 2 }).rows).toHaveLength(2)
  expect(activeWritingFeedback()).toHaveLength(12)
  expect(listFeedback().rows.filter(row => row.active)).toHaveLength(12)
})
