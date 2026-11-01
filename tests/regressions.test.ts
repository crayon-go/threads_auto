import Database from 'better-sqlite3'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createThreadAction } from '@/app/posts/actions'
import { approvePost, createDraft, listForApproval, updateDraft } from '@/lib/services/composer'
import { dueForPublish, publishPost } from '@/lib/services/publisher'
import { UNCERTAIN_PUBLICATION } from '@/lib/services/post-safety'
import { getPost, listPosts } from '@/lib/services/queue'
import { publishDue } from '@/lib/scheduler/jobs'
import { setSetting } from '@/lib/settings'
import { api, db, expectBlockedDatabaseOpen, media, sqlite } from './setup'

function draft(text: string, mediaType: 'TEXT' | 'IMAGE' = 'TEXT', scheduledAt?: string) {
  const result = createDraft(
    { text, media_type: mediaType, scheduled_at: scheduledAt },
    { forceStatus: 'approved' },
  )
  if (!result.ok) throw new Error(result.error)
  return result.id
}

async function finish<T>(operation: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync()
  return operation
}

describe('isolation guards', () => {
  it('rejects a synthetic file database before calling the native constructor', () => {
    const filename = join(tmpdir(), 'threads-auto-forbidden-test.sqlite')
    expectBlockedDatabaseOpen(() => new Database(filename))
    expectBlockedDatabaseOpen(() => Database(filename))
    expectBlockedDatabaseOpen(() => new Database(''))
    expect(db.prepare('SELECT 1 AS value').get()).toEqual({ value: 1 })
    expect(db.pragma('database_list')).toEqual([{ seq: 0, name: 'main', file: '' }])
  })

  it.each([
    '../src/lib/db',
    '../src/lib/db/index.ts',
    '../src/lib/db/../db/index.ts?isolation-control',
    fileURLToPath(new URL('../src/lib/db/index.ts', import.meta.url)),
  ])('rejects initializer import %s before loading the module', async (specifier) => {
    const nativeCalls = sqlite.nativeOpen.mock.calls.length
    // Runtime resolution exercises the plugin, not the existing @ alias mock.
    await expect(import(/* @vite-ignore */ specifier)).rejects.toThrow(
      'Forbidden test module before load:',
    )
    expect(sqlite.nativeOpen).toHaveBeenCalledTimes(nativeCalls)
  })
})

describe('D1: creation-time container snapshots on retry', () => {
  it.each([
    { name: 'FIXED D1: edited retry requires approval and publishes NEW from a new container', edit: true },
    { name: 'control: unedited retry reuses the container and publishes matching text', edit: false },
  ])('$name', async ({ edit }) => {
    const id = draft('OLD')
    api.state.failures = 1
    api.state.rejectStatus = 429
    expect(await finish(publishPost(id))).toEqual({
      ok: false, retryable: true, error: 'Synthetic publish rejection',
    })
    expect(getPost(id)).toMatchObject({
      status: 'approved', attempt_count: 0, threads_container_id: 'container-1', text: 'OLD',
      threads_media_id: null, publication_uncertain: 0,
    })
    expect(api.published).toEqual([])
    expect(api.containers.get('container-1')).toEqual({
      media_type: 'TEXT', text: 'OLD', topic_tag: undefined,
      link_attachment: undefined, reply_to_id: undefined,
    })

    if (edit) {
      expect(updateDraft(id, { text: 'NEW' }, 0)).toEqual({ ok: true })
      expect(getPost(id)).toMatchObject({
        status: 'pending', content_revision: 1, threads_container_id: null, container_fingerprint: null,
      })
      expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
      expect(api.publishContainer).toHaveBeenCalledTimes(1)
      expect(approvePost(id, 1)).toEqual({ ok: true })
    }
    const containerId = edit ? 'container-2' : 'container-1'
    expect(await finish(publishPost(id))).toEqual({
      ok: true, mediaId: 'media-1', permalink: 'https://example.invalid/media-1',
    })
    expect(getPost(id)).toMatchObject({
      status: 'published', attempt_count: 1, threads_container_id: containerId,
      threads_media_id: 'media-1', text: edit ? 'NEW' : 'OLD', error: null,
    })
    expect(api.published).toEqual([{ containerId, text: edit ? 'NEW' : 'OLD' }])
    expect(api.createContainer).toHaveBeenCalledTimes(edit ? 2 : 1)
    expect(api.getContainerStatus.mock.calls).toEqual([['container-1'], [containerId]])
    expect(api.publishContainer.mock.calls).toEqual([['container-1'], [containerId]])
    expect(media.markUsed).toHaveBeenCalledExactlyOnceWith(id)
  })
})

describe('D2: manual self-thread action approval routing', () => {
  it.each([
    { name: 'FIXED D2: auto_publish=true still leaves the manual self-thread pending', auto: true, status: 'pending' },
    { name: 'control: auto_publish=false leaves the manual self-thread pending', auto: false, status: 'pending' },
  ])('$name', async ({ auto, status }) => {
    setSetting('auto_publish', auto)
    const parent = draft('Published parent fixture')
    db.prepare("UPDATE posts SET status='published', threads_media_id='parent-media' WHERE id=?").run(parent)
    const form = new FormData()
    form.set('parent_post_id', String(parent))
    form.set('text', 'Manual continuation')
    expect(await createThreadAction(null, form)).toMatchObject({ ok: true })

    const children = listPosts().filter((post) => post.type === 'self_thread')
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({
      status, text: 'Manual continuation', parent_post_id: parent, reply_to_threads_id: 'parent-media',
    })
    expect(listForApproval().map((post) => post.id)).toEqual([children[0].id])
    expect(api.createContainer).not.toHaveBeenCalled()
    expect(api.publishContainer).not.toHaveBeenCalled()
  })

  it('control: explicit forceStatus=pending overrides auto_publish=true', () => {
    setSetting('auto_publish', true)
    const result = createDraft({ text: 'Manual draft' }, { forceStatus: 'pending' })
    if (!result.ok) throw new Error(result.error)
    expect(getPost(result.id)?.status).toBe('pending')
    expect(listForApproval().map((post) => post.id)).toEqual([result.id])
  })
})

describe('D3: publishDue head-of-queue starvation', () => {
  it('logs a row exception, preserves uncertainty and continues the bounded batch', async () => {
    const first = draft('Lost publish response', 'TEXT', '2026-01-15T11:00:00Z')
    const feed = draft('Held behind uncertain feed', 'TEXT', '2026-01-15T11:01:00Z')
    const reply = createDraft({ text: 'Safe reply', type: 'reply', reply_to_threads_id: 'parent-media', scheduled_at: '2026-01-15T11:02:00Z' }, { forceStatus: 'approved' })
    if (!reply.ok) throw new Error(reply.error)
    const fourth = draft('Outside this batch', 'TEXT', '2026-01-15T11:03:00Z')
    const root = createDraft({ text: 'Known root' }, { forceStatus: 'pending' })
    if (!root.ok) throw new Error(root.error)
    db.prepare("UPDATE posts SET status='published',threads_media_id='root-media' WHERE id=?").run(root.id)
    db.prepare('UPDATE posts SET parent_post_id=? WHERE id=?').run(root.id, reply.id)
    db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,text,status,replied_post_id,spam_score)
      VALUES ('parent-media',?,'Known question','drafted',?,0)`).run(root.id, reply.id)
    api.publishContainer.mockRejectedValueOnce(new TypeError('Synthetic lost publish response'))
    const prepare = db.prepare.bind(db)
    let protectedRow: ReturnType<typeof getPost>
    let intercepted = false
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (!intercepted && sql.includes("UPDATE posts SET status='failed', publication_uncertain=1")) {
        intercepted = true
        // Model a quarantine write that commits locally before its acknowledgement fails.
        prepare(sql).run(UNCERTAIN_PUBLICATION, first)
        protectedRow = getPost(first)
        throw new Error('Synthetic quarantine acknowledgement failure')
      }
      return prepare(sql)
    })
    try {
      await finish(publishDue())
      expect(intercepted).toBe(true)
      expect(getPost(first)).toEqual(protectedRow)
      expect(getPost(first)).toMatchObject({ status: 'failed', publication_uncertain: 1, attempt_count: 1, threads_container_id: 'container-1' })
      expect(getPost(feed)).toMatchObject({ status: 'approved', attempt_count: 0 })
      // The approved reply goes through the publish queue (reply gap) instead of this batch.
      expect(getPost(reply.id)).toMatchObject({ status: 'published', attempt_count: 1, publish_requested_at: null, publish_error: null })
      // Its batch slot goes to the next post, which waits behind the uncertain first post like the feed.
      expect(getPost(fourth)).toMatchObject({ status: 'approved', attempt_count: 0 })
      expect(getPost(fourth)?.publish_checked_at).not.toBeNull()
      expect(media.blockedAttachmentReason.mock.calls).toEqual([[first], [feed], [fourth], [reply.id]])
      expect(db.prepare("SELECT message, detail_json FROM activity_log WHERE category='scheduler' AND level='error'").all())
        .toEqual([{ message: expect.stringContaining(`#${first}`), detail_json: expect.stringContaining('Synthetic quarantine acknowledgement failure') }])
      expect(await publishPost(first)).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
      expect(api.publishContainer.mock.calls).toEqual([['container-1'], ['container-2']])
      expect(api.published).toEqual([{ containerId: 'container-2', text: 'Safe reply' }])
      expect(media.markUsed).toHaveBeenCalledExactlyOnceWith(reply.id)
    } finally {
      spy.mockRestore()
    }
  })

  it('FIXED D3: three unvaried images rotate so ready text publishes in the second cycle', async () => {
    const images = [1, 2, 3].map((n) => {
      const id = draft(`Image ${n}`, 'IMAGE', `2026-01-15T10:0${n}:00.000Z`)
      const path = `/synthetic-only/image-${n}.jpg`
      db.prepare("INSERT INTO media_assets (id, filename, path, kind, status, screen_state, used_by_post_id) VALUES (?, ?, ?, 'image', 'reserved', 'passed', ?)")
        .run(n, `image-${n}.jpg`, path, id)
      db.prepare("INSERT INTO post_media (post_id, kind, local_path) VALUES (?, 'image', ?)").run(id, path)
      return id
    })
    const text = draft('Ready text', 'TEXT', '2026-01-15T10:04:00.000Z')
    expect(dueForPublish(new Date().toISOString(), 4).map((post) => post.id)).toEqual([...images, text])

    const firstCheck = '2026-01-15T12:00:00Z'
    await publishDue()
    for (const id of images) {
      expect(getPost(id)).toMatchObject({
        status: 'approved', attempt_count: 0, threads_container_id: null,
        publish_checked_at: firstCheck, content_checked_at: firstCheck,
      })
    }
    expect(getPost(text)).toMatchObject({ status: 'approved', publish_checked_at: null })
    expect(media.blockedAttachmentReason.mock.calls).toEqual(images.map((id) => [id]))
    expect(api.getPublishingLimit).not.toHaveBeenCalled()
    expect(api.createContainer).not.toHaveBeenCalled()
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(dueForPublish(new Date().toISOString(), 3).map((post) => post.id)).toEqual([text, ...images.slice(0, 2)])

    await vi.advanceTimersByTimeAsync(120_000)
    const operation = publishDue()
    await vi.advanceTimersByTimeAsync(30_000)
    await operation
    expect(getPost(text)).toMatchObject({ status: 'published', attempt_count: 1, published_at: '2026-01-15T12:02:30Z' })
    for (const id of images) {
      expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0, threads_container_id: null, content_checked_at: firstCheck })
    }
    expect(getPost(images[0])?.publish_checked_at).toBe('2026-01-15T12:02:30Z')
    expect(getPost(images[1])?.publish_checked_at).toBe('2026-01-15T12:02:30Z')
    expect(getPost(images[2])?.publish_checked_at).toBe(firstCheck)
    expect(media.blockedAttachmentReason.mock.calls).toEqual([...images, text, ...images.slice(0, 2)].map((id) => [id]))
    expect(media.isVariationQueued.mock.calls).toEqual([[1], [2], [3], [1], [2]])
    expect(media.enqueueVariation.mock.calls).toEqual([[1], [2], [3]])
    expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
    expect(api.published).toEqual([{ containerId: 'container-1', text: 'Ready text' }])
    expect(media.markUsed).toHaveBeenCalledExactlyOnceWith(text)
  })

  it('control: ready text alone publishes through real publishDue', async () => {
    const id = draft('Ready text', 'TEXT', '2026-01-15T10:04:00.000Z')
    await finish(publishDue())
    expect(getPost(id)).toMatchObject({ status: 'published', attempt_count: 1, text: 'Ready text' })
    expect(api.published).toEqual([{ containerId: 'container-1', text: 'Ready text' }])
    expect(dueForPublish(new Date().toISOString(), 3)).toEqual([])
  })
})
