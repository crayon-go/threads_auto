import { describe, expect, it, vi } from 'vitest'
import { approvePost, createDraft, deleteDraft, rejectPost, updateDraft } from '@/lib/services/composer'
import { beginGeneration, contentFingerprint, UNCERTAIN_PUBLICATION } from '@/lib/services/post-safety'
import { mediaBindingError } from '@/lib/services/media-bindings'
import { dueForPublish, publishPost } from '@/lib/services/publisher'
import { getPost, getPostMedia, type PostRow } from '@/lib/services/queue'
import { setSetting } from '@/lib/settings'
import { recoverStuckPublishing } from '@/lib/scheduler/jobs'
import { api, db, media } from './setup'

// This suite tests publication state/races, not bytes. Keep real DB binding validation.
vi.mock('@/lib/services/media-integrity', () => {
  class MediaIntegrityError extends Error {}
  return { MediaIntegrityError, verifyPostMedia: async (id: number) => {
    const error = mediaBindingError(id)
    if (error) throw new MediaIntegrityError(error)
  } }
})

function draft(mediaType: 'TEXT' | 'VIDEO' = 'TEXT') {
  const result = createDraft({ text: 'OLD', media_type: mediaType }, { forceStatus: 'approved' })
  if (!result.ok) throw new Error(result.error)
  if (mediaType === 'VIDEO') {
    const path = `/synthetic/video-${result.id}.mp4`
    const hash = 'a'.repeat(64)
    const asset = db.prepare(`INSERT INTO media_assets
      (filename, path, kind, status, screen_state, used_by_post_id, source_sha256)
      VALUES (?, ?, 'video', 'reserved', 'passed', ?, ?)`)
      .run(`video-${result.id}.mp4`, path, result.id, hash)
    db.prepare(`INSERT INTO post_media (post_id, kind, local_path, alt_text, asset_id, source_sha256, media_sha256)
      VALUES (?, 'video', ?, 'OLD ALT', ?, ?, ?)`).run(result.id, path, asset.lastInsertRowid, hash, hash)
  }
  return result.id
}

async function finish<T>(operation: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(0)
  await vi.runAllTimersAsync()
  return operation
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function existingContainer(id: number) {
  const post = getPost(id)!
  const containerId = await api.createContainer({
    media_type: post.media_type, text: post.text,
    video_url: post.media_type === 'VIDEO' ? 'https://example.invalid/video.mp4' : undefined,
  })
  db.prepare('UPDATE posts SET threads_container_id=?, container_fingerprint=? WHERE id=?')
    .run(containerId, contentFingerprint(post, getPostMedia(id)), id)
  return containerId
}

describe('publication uncertainty', () => {
  it('persists the dispatch marker only in the durable claim immediately before publishing', async () => {
    const id = draft()
    const checked = '2026-01-15T11:00:00Z'
    db.prepare('UPDATE posts SET publish_checked_at=? WHERE id=?').run(checked, id)
    const status = deferred<Awaited<ReturnType<typeof api.getContainerStatus>>>()
    api.getContainerStatus.mockReturnValueOnce(status.promise)
    let duringRequest: PostRow | undefined
    api.publishContainer.mockImplementationOnce(async () => {
      expect(db.inTransaction).toBe(false)
      duringRequest = getPost(id)
      throw new TypeError('Synthetic lost response')
    })
    const operation = publishPost(id)
    await vi.advanceTimersByTimeAsync(30_000)
    const beforeDispatch = getPost(id)
    expect(api.publishContainer).not.toHaveBeenCalled()
    status.resolve({ status: 'FINISHED' })
    expect(await finish(operation)).toMatchObject({ ok: false, retryable: false })
    expect(beforeDispatch).toMatchObject({ status: 'publishing', publication_uncertain: 0,
      publish_checked_at: checked, publish_dispatched_at: null })
    expect(duringRequest).toMatchObject({ status: 'publishing', publication_uncertain: 1,
      publish_checked_at: checked, publish_dispatched_at: '2026-01-15T12:00:30Z' })
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1,
      publish_checked_at: checked, publish_dispatched_at: duringRequest?.publish_dispatched_at })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
  })

  it.each([503, 0, 'network', 'missing-id', 'empty-id'] as const)(
    'stops after %s and refuses every mutation or subsequent publish', async (failure) => {
      const id = draft()
      let duringRequest: PostRow | undefined
      const publish = api.publishContainer.getMockImplementation()!
      api.publishContainer.mockImplementationOnce(async (containerId) => {
        duringRequest = getPost(id)
        if (typeof failure === 'number') {
          api.state.failures = 1
          api.state.rejectStatus = failure
          return publish(containerId)
        }
        // The remote side can succeed even though its response is lost or malformed.
        await publish(containerId)
        if (failure === 'network') throw new TypeError('Synthetic connection reset')
        return failure === 'empty-id' ? '' : undefined as unknown as string
      })

      expect(await finish(publishPost(id))).toEqual({
        ok: false, retryable: false, error: UNCERTAIN_PUBLICATION,
      })
      expect(duringRequest).toMatchObject({
        status: 'publishing', publication_uncertain: 1, threads_media_id: null,
        threads_container_id: 'container-1', container_fingerprint: expect.any(String),
      })
      expect(getPost(id)).toMatchObject({
        status: 'failed', publication_uncertain: 1, attempt_count: 1,
        threads_container_id: 'container-1', threads_media_id: null, error: UNCERTAIN_PUBLICATION,
      })
      const stopped = getPost(id)
      const denied = { ok: false, error: UNCERTAIN_PUBLICATION }
      expect(approvePost(id)).toEqual(denied)
      expect(updateDraft(id, { text: 'NEW' })).toEqual(denied)
      expect(deleteDraft(id)).toEqual(denied)
      expect(rejectPost(id)).toEqual(denied)
      expect(beginGeneration(id)).toEqual(denied)
      expect(await publishPost(id)).toEqual({ ...denied, retryable: false })
      expect(getPost(id)).toEqual(stopped)
      expect(dueForPublish(new Date().toISOString())).toEqual([])
      expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
      expect(api.createContainer).toHaveBeenCalledTimes(1)
      expect(api.getContainerStatus).toHaveBeenCalledTimes(1)
      expect(api.publishContainer).toHaveBeenCalledTimes(1)
      expect(api.published).toEqual(typeof failure === 'number' ? [] : [{ containerId: 'container-1', text: 'OLD' }])
      expect(api.getPost).not.toHaveBeenCalled()
      expect(media.markUsed).not.toHaveBeenCalled()
    },
  )

  it.each([false, true])('persists success before enrichment (enrichment fails=%s)', async (fails) => {
    const id = draft()
    let beforeEnrichment: PostRow | undefined
    api.getPost.mockImplementationOnce(async () => {
      beforeEnrichment = getPost(id)
      if (fails) throw new Error('Synthetic enrichment failure')
      return { permalink: 'https://example.invalid/enriched' }
    })
    expect(await finish(publishPost(id))).toEqual({
      ok: true, mediaId: 'media-1', permalink: fails ? null : 'https://example.invalid/enriched',
    })
    expect(beforeEnrichment).toMatchObject({
      status: 'published', threads_media_id: 'media-1', publication_uncertain: 0,
      published_at: expect.any(String), permalink: null, error: null,
    })
    expect(getPost(id)).toMatchObject({ status: 'published', threads_media_id: 'media-1' })
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
    expect(media.markUsed).toHaveBeenCalledExactlyOnceWith(id)
  })

  it.each(['new', 'existing'])('never republishes a PUBLISHED %s container without a media ID', async (kind) => {
    const id = draft()
    if (kind === 'existing') await existingContainer(id)
    api.getContainerStatus.mockResolvedValueOnce({ status: 'PUBLISHED' })
    expect(await finish(publishPost(id))).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1, threads_media_id: null,
      publish_dispatched_at: null })
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.getContainerStatus).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).not.toHaveBeenCalled()
  })

  it('quarantines an unproven legacy container before any remote request', async () => {
    const id = draft()
    db.prepare("UPDATE posts SET threads_container_id='legacy-container' WHERE id=?").run(id)
    const legacy = getPost(id)
    for (const change of [() => approvePost(id), () => rejectPost(id), () => deleteDraft(id),
      () => updateDraft(id, { text: 'NEW' }), () => beginGeneration(id)]) {
      expect(change()).toEqual({ ok: false, error: UNCERTAIN_PUBLICATION })
    }
    expect(getPost(id)).toEqual(legacy)
    expect(await publishPost(id)).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1, attempt_count: 0,
      publish_dispatched_at: null })
    expect(api.getPublishingLimit).not.toHaveBeenCalled()
    expect(api.getContainerStatus).not.toHaveBeenCalled()
    expect(api.createContainer).not.toHaveBeenCalled()
    expect(api.publishContainer).not.toHaveBeenCalled()
  })

  it.each([1, 2])('preserves confirmed remote success when %s local writes fail', async (failures) => {
    const id = draft()
    let remaining = failures
    const original = db.prepare.bind(db)
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    const prepare = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes("SET status='published', threads_media_id=") && remaining-- > 0) {
        throw new Error('Synthetic local write failure')
      }
      return original(sql)
    })
    try {
      const result = await finish(publishPost(id))
      expect(result).toMatchObject({ ok: true, mediaId: 'media-1' })
      expect(api.publishContainer).toHaveBeenCalledTimes(1)
      if (failures === 1) {
        expect(getPost(id)).toMatchObject({ status: 'published', threads_media_id: 'media-1', publication_uncertain: 0 })
      } else {
        expect(result).toMatchObject({ warning: expect.stringContaining('media-1') })
        expect(diagnostic).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ postId: id, mediaId: 'media-1' }))
        expect(getPost(id)).toMatchObject({ status: 'publishing', publication_uncertain: 1 })
        expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
      }
    } finally {
      prepare.mockRestore()
      diagnostic.mockRestore()
    }
  })

  it.each(['before-send', 'after-send'])('recovery during %s never permits a second publication', async (stage) => {
    const id = draft()
    const status = deferred<Awaited<ReturnType<typeof api.getContainerStatus>>>()
    const response = deferred<string>()
    if (stage === 'before-send') api.getContainerStatus.mockReturnValueOnce(status.promise)
    else api.publishContainer.mockReturnValueOnce(response.promise)
    const operation = publishPost(id)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    db.prepare("UPDATE posts SET updated_at='2000-01-01T00:00:00Z' WHERE id=?").run(id)
    expect(recoverStuckPublishing()).toBe(1)
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1,
      publish_dispatched_at: stage === 'after-send' ? expect.any(String) : null })
    expect(approvePost(id)).toMatchObject({ ok: false })
    status.resolve({ status: 'FINISHED' })
    response.resolve('confirmed-media')
    const result = await finish(operation)
    expect(result.ok).toBe(stage === 'after-send')
    expect(api.publishContainer).toHaveBeenCalledTimes(stage === 'after-send' ? 1 : 0)
    if (stage === 'after-send') expect(getPost(id)).toMatchObject({ status: 'published', threads_media_id: 'confirmed-media' })
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
  })
})

describe('publish preparation and operation locks', () => {
  it('waits for an existing IN_PROGRESS container instead of publishing or replacing it', async () => {
    const id = draft()
    const containerId = await existingContainer(id)
    api.getContainerStatus.mockResolvedValueOnce({ status: 'IN_PROGRESS' })
      .mockResolvedValueOnce({ status: 'IN_PROGRESS' })
    const operation = publishPost(id)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.getContainerStatus).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(api.getContainerStatus).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(getPost(id)).toMatchObject({ status: 'publishing', publication_uncertain: 0 })
    await vi.advanceTimersByTimeAsync(1)
    expect(await operation).toMatchObject({ ok: true })
    expect(api.getContainerStatus.mock.calls).toEqual([[containerId], [containerId], [containerId]])
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).toHaveBeenCalledExactlyOnceWith(containerId)
  })

  it.each(['preflight', 'prepublish'].flatMap((stage) =>
    ['text', 'link', 'alt', 'path'].map((change) => ({ stage, change })),
  ))('blocks changed $change during async $stage', async ({ stage, change }) => {
    // Direct SQL models writers that do not bump content_revision; the fingerprint must catch them.
    const attachment = change === 'alt' || change === 'path'
    const id = draft(attachment ? 'VIDEO' : 'TEXT')
    if (attachment) await existingContainer(id) // Reuse avoids hosting; DB identity still gets checked.
    const quota = deferred<Awaited<ReturnType<typeof api.getPublishingLimit>>>()
    const status = deferred<Awaited<ReturnType<typeof api.getContainerStatus>>>()
    if (stage === 'preflight') api.getPublishingLimit.mockReturnValueOnce(quota.promise)
    else api.getContainerStatus.mockReturnValueOnce(status.promise)
    const createsBefore = api.createContainer.mock.calls.length
    const operation = publishPost(id)
    await vi.advanceTimersByTimeAsync(0)
    if (stage === 'prepublish') await vi.advanceTimersByTimeAsync(30_000)
    expect(getPost(id)?.status).toBe(stage === 'preflight' ? 'approved' : 'publishing')
    if (change === 'text') db.prepare("UPDATE posts SET text='NEW' WHERE id=?").run(id)
    if (change === 'link') db.prepare("UPDATE posts SET link_attachment='https://example.invalid/new' WHERE id=?").run(id)
    if (change === 'alt') db.prepare("UPDATE post_media SET alt_text='NEW ALT' WHERE post_id=?").run(id)
    if (change === 'path') db.prepare("UPDATE post_media SET local_path='/synthetic/new.mp4' WHERE post_id=?").run(id)
    const changedMedia = getPostMedia(id)
    quota.resolve({ quotaUsage: 0, quotaTotal: 250, replyUsage: 0, replyTotal: 1000 })
    status.resolve({ status: 'FINISHED' })
    expect(await finish(operation)).toMatchObject({ ok: false, retryable: false })
    expect(getPost(id)).toMatchObject({
      status: 'pending',
      content_revision: 1,
      attempt_count: stage === 'preflight' ? 0 : 1,
      text: change === 'text' ? 'NEW' : 'OLD', publication_uncertain: 0,
    })
    expect(getPostMedia(id)).toEqual(changedMedia)
    if (stage === 'preflight') expect(api.createContainer).toHaveBeenCalledTimes(createsBefore)
    else expect(getPost(id)).toMatchObject({ threads_container_id: null, container_fingerprint: null })
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(approvePost(id, 0)).toMatchObject({ ok: false })
    expect(api.publishContainer).not.toHaveBeenCalled()
  })

  it('allows only one overlapping publisher and rejects mutations while its request is pending', async () => {
    const id = draft()
    const response = deferred<string>()
    api.publishContainer.mockReturnValueOnce(response.promise)
    const first = publishPost(id)
    const second = publishPost(id)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await second).toMatchObject({ ok: false, retryable: false })
    expect(getPost(id)).toMatchObject({ status: 'publishing', attempt_count: 1, publication_uncertain: 1 })
    expect(approvePost(id)).toMatchObject({ ok: false })
    expect(updateDraft(id, { text: 'NEW' })).toMatchObject({ ok: false })
    expect(rejectPost(id)).toMatchObject({ ok: false })
    expect(deleteDraft(id)).toMatchObject({ ok: false })
    expect(beginGeneration(id)).toMatchObject({ ok: false })
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    response.resolve('confirmed-media')
    expect(await finish(first)).toMatchObject({ ok: true, mediaId: 'confirmed-media' })
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
  })

  it('rejects stale revision approval, edit, rejection, deletion, generation and direct publication', async () => {
    const id = draft()
    expect(updateDraft(id, { text: 'NEW' }, 0)).toEqual({ ok: true })
    const changed = getPost(id)
    expect(approvePost(id, 0)).toMatchObject({ ok: false })
    expect(updateDraft(id, { text: 'STALE' }, 0)).toMatchObject({ ok: false })
    expect(rejectPost(id, 'Stale reason', 0)).toMatchObject({ ok: false })
    expect(deleteDraft(id, 0)).toMatchObject({ ok: false })
    expect(beginGeneration(id, 0)).toMatchObject({ ok: false })
    expect(getPost(id)).toEqual(changed)
    expect(approvePost(id, 1)).toEqual({ ok: true })
    const approved = getPost(id)
    expect(await publishPost(id, 0)).toMatchObject({ ok: false, retryable: false })
    expect(getPost(id)).toEqual(approved)
    expect(api.getPublishingLimit).not.toHaveBeenCalled()
    expect(api.createContainer).not.toHaveBeenCalled()
    expect(api.publishContainer).not.toHaveBeenCalled()
  })

  it('keeps mock drafts pending and blocks both approval and a bypassed direct publish', async () => {
    setSetting('auto_publish', true)
    const result = createDraft({ text: 'Mock output', generated_by: 'mock' }, { forceStatus: 'approved' })
    if (!result.ok) throw new Error(result.error)
    expect(getPost(result.id)).toMatchObject({ status: 'pending', generated_by: 'mock' })
    expect(approvePost(result.id)).toMatchObject({ ok: false })
    expect(await publishPost(result.id)).toMatchObject({ ok: false, retryable: false })
    db.prepare("UPDATE posts SET status='approved' WHERE id=?").run(result.id)
    expect(await publishPost(result.id)).toMatchObject({ ok: false, retryable: false })
    expect(getPost(result.id)).toMatchObject({ status: 'failed', publication_uncertain: 0, attempt_count: 0 })
    expect(api.getPublishingLimit).not.toHaveBeenCalled()
    expect(api.createContainer).not.toHaveBeenCalled()
    expect(api.publishContainer).not.toHaveBeenCalled()
  })
})
