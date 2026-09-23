import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { MediaIntegrityError } from '@/lib/services/media-integrity'
import { contentFingerprint } from '@/lib/services/post-safety'
import { publishPost } from '@/lib/services/publisher'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { api, db } from './setup'

const fake = vi.hoisted(() => ({ host: vi.fn(), remove: vi.fn(), verify: vi.fn() }))
vi.mock('@/lib/clients/media-host', () => ({ hostMediaRows: fake.host }))
vi.mock('@/lib/clients/r2', () => ({ deleteObject: fake.remove }))
// Cleanup ownership only: never access real image bytes, hosting, or object storage.
vi.mock('node:fs/promises', () => ({ default: { access: vi.fn(async () => {}) } }))
vi.mock('@/lib/services/media-integrity', () => ({
  MediaIntegrityError: class extends Error {
    constructor(message: string, readonly code = 'invalid') { super(message) }
  }, verifyPostMedia: fake.verify,
}))

const batches: { keys: string[]; cleanup: () => Promise<void> }[] = []

beforeEach(() => {
  batches.length = 0
  fake.remove.mockReset().mockResolvedValue(undefined)
  fake.verify.mockReset().mockResolvedValue(undefined)
  fake.host.mockReset().mockImplementation(async (id: number) => {
    const keys = getPostMedia(id).map((row) => `post-${id}/batch-${batches.length}-${row.position}`)
    const cleanup = vi.fn(async () => { await Promise.all(keys.map((key) => fake.remove(key))) })
    batches.push({ keys, cleanup })
    return { keys, cleanup, urls: keys.map((key) => ({ kind: 'image', url: `https://example.invalid/${key}` })) }
  })
})

function draft(count = 1) {
  const result = createDraft({ text: 'Synthetic image post', media_type: count === 1 ? 'IMAGE' : 'CAROUSEL' },
    { forceStatus: 'approved' })
  if (!result.ok) throw new Error(result.error)
  for (let position = 0; position < count; position++) {
    db.prepare(`INSERT INTO post_media (post_id, kind, local_path, generated_path, position)
      VALUES (?, 'image', ?, ?, ?)`).run(result.id, `/synthetic/source-${position}.jpg`,
      `/synthetic/final-${position}.jpg`, position)
  }
  return result.id
}

async function existingContainer(id: number) {
  const post = getPost(id)!
  const containerId = await api.createContainer({ media_type: post.media_type, text: post.text })
  db.prepare('UPDATE posts SET threads_container_id=?, container_fingerprint=? WHERE id=?')
    .run(containerId, contentFingerprint(post, getPostMedia(id)), id)
  db.prepare("UPDATE post_media SET r2_key='retained-key' WHERE post_id=?").run(id)
  return containerId
}

async function settle<T>(operation: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(30_000)
  return operation
}

describe('publisher cleanup ownership', () => {
  it('cleans the hosted batch when the second carousel child fails definitively', async () => {
    const id = draft(2)
    api.createContainer.mockImplementationOnce(api.createContainer.getMockImplementation()!)
      .mockRejectedValueOnce(new api.ThreadsApiError('Second child rejected', 400))
    expect(await settle(publishPost(id))).toMatchObject({ ok: false, retryable: false })
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 0, threads_container_id: null })
    expect(api.createContainer).toHaveBeenCalledTimes(2)
    expect(api.createContainer.mock.calls.every(([input]) => input.is_carousel_item)).toBe(true)
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(batches[0].cleanup).toHaveBeenCalledOnce()
    expect(fake.remove.mock.calls).toEqual(batches[0].keys.map((key) => [key]))
  })

  it('retains a failed child batch for retry and later cleans both retained and fresh keys', async () => {
    const id = draft(2)
    api.createContainer.mockImplementationOnce(api.createContainer.getMockImplementation()!)
      .mockRejectedValueOnce(new api.ThreadsApiError('Temporary child failure', 503))
    expect(await settle(publishPost(id))).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', threads_container_id: null })
    expect(getPostMedia(id).map((row) => row.r2_key)).toEqual(batches[0].keys)
    await vi.runAllTimersAsync()
    expect(fake.remove).not.toHaveBeenCalled()

    expect(await settle(publishPost(id))).toMatchObject({ ok: true })
    expect(fake.host).toHaveBeenCalledTimes(2)
    expect(getPostMedia(id).map((row) => row.r2_key)).toEqual(batches[1].keys)
    expect(fake.remove).not.toHaveBeenCalled()
    // A later binding must never become a delayed cleanup target.
    db.prepare("UPDATE post_media SET r2_key='needed-by-later-work' WHERE post_id=?").run(id)
    await vi.advanceTimersByTimeAsync(599_999)
    expect(fake.remove).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fake.remove.mock.calls.map(([key]) => key).sort()).toEqual(batches.flatMap((batch) => batch.keys).sort())
    expect(batches[0].cleanup).not.toHaveBeenCalled()
    expect(batches[1].cleanup).toHaveBeenCalledOnce()
  })

  it('keeps A and B across two fresh-hosting failures, then cleans A, B and C after success', async () => {
    const id = draft(2)
    for (let attempt = 0; attempt < 2; attempt++) {
      api.createContainer.mockImplementationOnce(api.createContainer.getMockImplementation()!)
        .mockRejectedValueOnce(new api.ThreadsApiError('Temporary child failure', 503))
      expect(await settle(publishPost(id))).toMatchObject({ ok: false, retryable: true })
      expect(getPostMedia(id).map((row) => row.r2_key)).toEqual(batches[attempt].keys)
      await vi.runAllTimersAsync()
      expect(fake.remove).not.toHaveBeenCalled()
    }
    expect(await settle(publishPost(id))).toMatchObject({ ok: true })
    expect(fake.host).toHaveBeenCalledTimes(3)
    expect(fake.remove).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(600_000)
    const allKeys = batches.flatMap((batch) => batch.keys).sort()
    expect(fake.remove.mock.calls.map(([key]) => key).sort()).toEqual(allKeys)
    // Deletion is best-effort, not proof that historical tracking can be removed.
    expect(db.prepare('SELECT object_key FROM post_hosted_objects WHERE post_id=? ORDER BY object_key').all(id))
      .toEqual(allKeys.map((object_key) => ({ object_key })))
  })

  it('recovers ledger-only keys after a publisher module restart without deleting later ledger entries', async () => {
    const id = draft()
    await existingContainer(id)
    db.prepare('INSERT INTO post_hosted_objects VALUES (?, ?, ?)').run('older-ledger-only-key', id, new Date().toISOString())
    vi.resetModules()
    const restarted = await import('@/lib/services/publisher')
    expect(restarted.publishPost).not.toBe(publishPost)
    expect(await restarted.publishPost(id)).toMatchObject({ ok: true })
    expect(fake.host).not.toHaveBeenCalled()
    expect(fake.remove).not.toHaveBeenCalled()
    db.prepare('INSERT INTO post_hosted_objects VALUES (?, ?, ?)').run('needed-by-later-work', id, new Date().toISOString())
    db.prepare("UPDATE post_media SET r2_key='needed-by-later-work' WHERE post_id=?").run(id)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(fake.remove.mock.calls.map(([key]) => key).sort()).toEqual(['older-ledger-only-key', 'retained-key'])
    expect(db.prepare('SELECT COUNT(*) AS count FROM post_hosted_objects WHERE post_id=?').get(id)).toEqual({ count: 3 })
  })

  it.each([
    { failure: 'ledger', cleanupFails: false },
    { failure: 'binding', cleanupFails: false },
    { failure: 'binding', cleanupFails: true },
  ])('rolls back failed $failure registration, cleans only the unreferenced batch (cleanup fails=$cleanupFails)', async ({ failure, cleanupFails }) => {
    const id = draft(2)
    db.prepare("UPDATE post_media SET r2_key='legacy-needed-key' WHERE post_id=?").run(id)
    if (cleanupFails) fake.remove.mockRejectedValue(new Error('Synthetic cleanup failure'))
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      const target = failure === 'ledger' ? sql.includes('INSERT INTO post_hosted_objects')
        : sql.startsWith('UPDATE post_media SET r2_key=?, r2_url=?')
      if (target) {
        const run = statement.run.bind(statement)
        vi.spyOn(statement, 'run').mockImplementation((...args: unknown[]) => {
          // Fail the second fresh key/write, after the transaction has done some work.
          if (args[0] === batches[0]?.keys[1]) {
            throw Object.assign(new Error('Synthetic registration lock'), { code: 'SQLITE_BUSY' })
          }
          return run(...args)
        })
      }
      return statement
    })
    try {
      expect(await settle(publishPost(id))).toMatchObject({ ok: false, retryable: true, error: 'Synthetic registration lock' })
      expect(getPost(id)).toMatchObject({ status: 'approved', publication_uncertain: 0, threads_container_id: null })
      expect(api.createContainer).not.toHaveBeenCalled()
      expect(batches[0].cleanup).toHaveBeenCalledOnce()
      expect(fake.remove.mock.calls.map(([key]) => key).sort()).toEqual([...batches[0].keys].sort())
      expect(getPostMedia(id).map((row) => row.r2_key)).toEqual(['legacy-needed-key', 'legacy-needed-key'])
      expect(db.prepare('SELECT object_key FROM post_hosted_objects WHERE post_id=?').all(id))
        .toEqual([{ object_key: 'legacy-needed-key' }])
      await vi.runAllTimersAsync()
      expect(fake.remove).toHaveBeenCalledTimes(2)
    } finally {
      spy.mockRestore()
    }
  })

  it.each(['success', 'terminal failure'] as const)('cleans saved keys on reused-container %s', async (outcome) => {
    const id = draft()
    const containerId = await existingContainer(id)
    if (outcome === 'terminal failure') {
      api.publishContainer.mockRejectedValueOnce(new api.ThreadsApiError('Definite rejection', 400))
    }
    // Reuse has no settle timer; observe cleanup relative to the actual completion.
    expect(await publishPost(id)).toMatchObject({ ok: outcome === 'success' })
    expect(fake.host).not.toHaveBeenCalled()
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).toHaveBeenCalledExactlyOnceWith(containerId)
    if (outcome === 'success') {
      expect(fake.remove).not.toHaveBeenCalled()
      db.prepare("UPDATE post_media SET r2_key='needed-by-later-work' WHERE post_id=?").run(id)
      await vi.advanceTimersByTimeAsync(599_999)
      expect(fake.remove).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
    } else {
      expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 0,
        threads_container_id: null, container_fingerprint: null })
    }
    expect(fake.remove).toHaveBeenCalledExactlyOnceWith('retained-key')
  })

  it.each(['preflight', 'presend'])('waits without revoking approval or cleaning needed media on %s decode pressure', async (stage) => {
    const id = draft()
    if (stage === 'presend') fake.verify.mockResolvedValueOnce(undefined)
    fake.verify.mockRejectedValueOnce(new MediaIntegrityError('Synthetic decoder busy', 'busy'))
    expect(await settle(publishPost(id))).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', content_revision: 0, attempt_count: 0, publication_uncertain: 0 })
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(fake.remove).not.toHaveBeenCalled()
    expect(await settle(publishPost(id))).toMatchObject({ ok: true })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
  })

  it.each(['empty URLs', 'record failure'] as const)('acquires cleanup before %s', async (failure) => {
    const id = draft()
    if (failure === 'empty URLs') {
      const host = fake.host.getMockImplementation()!
      fake.host.mockImplementationOnce(async (postId: number) => ({ ...await host(postId), urls: [] }))
    }
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (failure === 'record failure' && sql.startsWith('UPDATE post_media SET r2_key=?, r2_url=?')) {
        throw new Error('Synthetic record failure')
      }
      return prepare(sql)
    })
    try {
      expect(await settle(publishPost(id))).toMatchObject({ ok: false, retryable: false })
      expect(api.createContainer).not.toHaveBeenCalled()
      expect(batches[0].cleanup).toHaveBeenCalledOnce()
      expect(fake.remove.mock.calls).toEqual(batches[0].keys.map((key) => [key]))
    } finally {
      spy.mockRestore()
    }
  })

  it.each(['fresh', 'reused'].flatMap((kind) =>
    ['network', '503', 'PUBLISHED', 'save failure'].map((failure) => ({ kind, failure })),
  ))('retains $kind objects on uncertain $failure', async ({ kind, failure }) => {
    const id = draft()
    if (kind === 'reused') await existingContainer(id)
    if (failure === 'network') api.publishContainer.mockRejectedValueOnce(new TypeError('Lost response'))
    if (failure === '503') api.publishContainer.mockRejectedValueOnce(new api.ThreadsApiError('Unknown result', 503))
    if (failure === 'PUBLISHED') api.getContainerStatus.mockResolvedValueOnce({ status: 'PUBLISHED' })
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (failure === 'save failure' && sql.includes("SET status='published', threads_media_id=")) {
        throw new Error('Synthetic success-save failure')
      }
      return prepare(sql)
    })
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const outcome = await settle(publishPost(id))
      expect(outcome).toMatchObject({ ok: failure === 'save failure' })
      if (failure === 'save failure') expect(outcome).toHaveProperty('warning')
      expect(getPost(id)?.publication_uncertain).toBe(1)
      await vi.runAllTimersAsync()
      expect(fake.remove).not.toHaveBeenCalled()
      for (const batch of batches) expect(batch.cleanup).not.toHaveBeenCalled()
      const keys = kind === 'reused' ? ['retained-key'] : batches[0].keys
      expect(db.prepare('SELECT object_key FROM post_hosted_objects WHERE post_id=? ORDER BY object_key').all(id))
        .toEqual([...keys].sort().map((object_key) => ({ object_key })))
    } finally {
      spy.mockRestore()
      diagnostic.mockRestore()
    }
  })

  it.each(['account retry', 'review'] as const)('retains hosted objects on %s deferral', async (reason) => {
    const id = draft()
    if (reason === 'account retry') {
      api.publishContainer.mockRejectedValueOnce(new api.ThreadsApiError('Account rate limit', 429))
    } else {
      fake.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new MediaIntegrityError('Review required'))
    }
    expect(await settle(publishPost(id))).toMatchObject({ ok: false })
    expect(getPost(id)).toMatchObject({ status: reason === 'review' ? 'pending' : 'approved', publication_uncertain: 0 })
    await vi.runAllTimersAsync()
    expect(batches[0].cleanup).not.toHaveBeenCalled()
    expect(fake.remove).not.toHaveBeenCalled()
  })
})
