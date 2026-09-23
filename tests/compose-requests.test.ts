import { beforeEach, expect, it, vi } from 'vitest'
import { createPostAction } from '../src/app/posts/actions'
import { deleteDraft, updateDraft } from '../src/lib/services/composer'
import { getPost } from '../src/lib/services/queue'
import { db } from './setup'

const remote = vi.hoisted(() => ({ publish: vi.fn() }))
vi.mock('@/lib/services/publisher', () => ({ publishPost: remote.publish }))

function form(text = 'Synthetic approved composition', immediate = true) {
  const data = new FormData()
  data.set('request_id', '911aeabb-0f6b-45c6-a515-78d28e6b6976')
  data.set('text', text)
  if (immediate) data.set('publish_now', 'on')
  return data
}

beforeEach(() => {
  remote.publish.mockReset().mockImplementation(async (id: number) => {
    db.prepare("UPDATE posts SET status='published',threads_media_id='synthetic-publication' WHERE id=?").run(id)
    return { ok: true, mediaId: 'synthetic-publication', permalink: null }
  })
})

it('resolves a repeated composition to its existing publication after the response was lost', async () => {
  const first = await createPostAction(null, form())
  const retried = await createPostAction(null, form())
  expect(first).toMatchObject({ ok: true })
  expect(retried).toMatchObject({ ok: true, postId: first.postId })
  expect(db.prepare('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 1 })
  expect(remote.publish).toHaveBeenCalledTimes(1)
})

it('does not create or dispatch another post when the original publication was deferred', async () => {
  remote.publish.mockResolvedValue({ ok: false, retryable: true, error: 'Synthetic minimum-gap delay' })
  const first = await createPostAction(null, form())
  const repeated = await createPostAction(null, form())
  expect(first).toMatchObject({ ok: false })
  expect(repeated.postId).toBe(first.postId)
  expect(db.prepare('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 1 })
  expect(remote.publish).toHaveBeenCalledTimes(1)
})

it('coalesces concurrent submissions while the first publish is still running', async () => {
  let finish!: () => void
  remote.publish.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ ok: true, permalink: null }) }))
  const first = createPostAction(null, form())
  const second = await createPostAction(null, form())
  finish()
  const firstResult = await first
  expect(second.postId).toBe(firstResult.postId)
  expect(remote.publish).toHaveBeenCalledTimes(1)
})

it('rejects changed payloads reusing a request key, including changing publication intent', async () => {
  const original = await createPostAction(null, form('Original', false))
  expect(await createPostAction(null, form('Different', false))).toMatchObject({ ok: false })
  expect(await createPostAction(null, form('Original', true))).toMatchObject({ ok: false })
  expect(getPost(original.postId!)?.text).toBe('Original')
  expect(db.prepare('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 1 })
  expect(remote.publish).not.toHaveBeenCalled()
})

it('keeps the receipt after deletion and does not recreate a deleted draft', async () => {
  const saved = await createPostAction(null, form('Disposable draft', false))
  expect(deleteDraft(saved.postId!, 0)).toEqual({ ok: true })
  expect(await createPostAction(null, form('Disposable draft', false))).toMatchObject({ ok: false })
  expect(db.prepare('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
})

it('returns the current record without overwriting edits or publishing it again', async () => {
  const saved = await createPostAction(null, form('Original draft', false))
  expect(updateDraft(saved.postId!, { text: 'Revised draft' }, 0)).toEqual({ ok: true })
  const repeated = await createPostAction(null, form('Original draft', false))
  expect(repeated.postId).toBe(saved.postId)
  expect(getPost(saved.postId!)?.text).toBe('Revised draft')
  expect(remote.publish).not.toHaveBeenCalled()
})

it('rejects missing request identity before any write or publication', async () => {
  const data = form()
  data.delete('request_id')
  expect(await createPostAction(null, data)).toMatchObject({ ok: false })
  expect(db.prepare('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
  expect(remote.publish).not.toHaveBeenCalled()
})

it('retains uncertain-publication protection on request replay', async () => {
  remote.publish.mockImplementation(async (id: number) => {
    db.prepare("UPDATE posts SET status='failed',publication_uncertain=1 WHERE id=?").run(id)
    return { ok: false, retryable: false, error: 'Synthetic unknown result' }
  })
  const first = await createPostAction(null, form())
  expect(await createPostAction(null, form())).toMatchObject({ ok: false, postId: first.postId })
  expect(getPost(first.postId!)?.publication_uncertain).toBe(1)
  expect(remote.publish).toHaveBeenCalledTimes(1)
})

it('rolls back draft creation if receipt persistence fails', async () => {
  db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON compose_requests BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END")
  await expect(createPostAction(null, form())).rejects.toThrow('synthetic receipt failure')
  expect(db.prepare('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
  expect(remote.publish).not.toHaveBeenCalled()
})
