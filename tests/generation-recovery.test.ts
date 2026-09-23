import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateNewPost, regeneratePost } from '../src/lib/services/content-generator'
import { recoverStuckGeneration } from '../src/lib/services/generation-recovery'
import { reserveAssets } from '../src/lib/services/media-manager'
import { beginGeneration, endGeneration, generationIsCurrent } from '../src/lib/services/post-safety'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { logWarn } from '@/lib/activity-log'
import { nowIso } from '@/lib/time'
import { db } from './setup'

const fake = vi.hoisted(() => ({
  ai: vi.fn<() => Promise<{ point: string; text: string; topic_tag: string; alt_texts: string[] }>>(),
  access: vi.fn<(path: string) => Promise<void>>(),
  capture: vi.fn<() => Promise<void>>(),
  verify: vi.fn<() => Promise<void>>(),
  vision: vi.fn<() => Promise<void>>(),
  retry: vi.fn<(fn: () => Promise<unknown>) => Promise<unknown>>(),
}))

vi.mock('@/lib/clients/claude', () => ({
  ClaudeNotConfiguredError: class extends Error {},
  isClaudeConfigured: () => true,
  generateStructured: fake.ai,
  withRetry: fake.retry,
}))
// Exercise the real reservation transaction, mocking only paid/filesystem boundaries.
vi.mock('@/lib/services/media-manager', () => import('../src/lib/services/media-manager'))
vi.mock('@/lib/media/file-hash', () => import('../src/lib/media/file-hash'))
vi.mock('../src/lib/media/file-hash', () => ({ fileDigest: async (path: string) => {
  expect(path.startsWith('/synthetic/')).toBe(true)
  return (path.includes('/generated/') ? 'b' : 'a').repeat(64)
} }))
vi.mock('@/lib/services/media-variants', () => ({
  recoverStuckVariations: vi.fn(() => 0),
  variationPath: async (path: string) => {
    const variant = db.prepare(`SELECT v.path FROM media_assets a JOIN media_variants v ON v.id=a.active_variant_id
      WHERE a.path=? AND v.asset_id=a.id AND v.source_sha256=a.source_sha256`).get(path) as { path: string } | undefined
    if (!variant) return null
    await fake.access(variant.path)
    return variant.path
  },
}))
// Delay the actual capture/verification boundaries while retaining real identity checks.
vi.mock('@/lib/services/media-integrity', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/services/media-integrity')>()
  return {
    ...real,
    captureAssetSnapshot: async (...args: Parameters<typeof real.captureAssetSnapshot>) => {
      await fake.capture()
      return real.captureAssetSnapshot(...args)
    },
    verifyMediaSnapshot: async (...args: Parameters<typeof real.verifyMediaSnapshot>) => {
      await fake.verify()
      return real.verifyMediaSnapshot(...args)
    },
    verifyPostMedia: async (...args: Parameters<typeof real.verifyPostMedia>) => {
      await fake.vision()
      return real.verifyPostMedia(...args)
    },
  }
})
vi.mock('@/lib/media/paths', () => ({ GENERATED_DIR: '/synthetic/generated' }))
vi.mock('../src/lib/media/paths', () => ({ isInsideMedia: (path: string) => path.startsWith('/synthetic/') }))
vi.mock('@/lib/media/image-prep', () => ({}))
vi.mock('../src/lib/media/image-prep', () => ({
  checkImage: () => null,
  readImageInfoWithDigest: async () => ({
    info: { width: 1080, height: 1080, format: 'jpeg', bytes: 100 }, sha256: 'b'.repeat(64),
  }),
}))
vi.mock('@/lib/media/spec', () => ({}))
vi.mock('@/lib/services/media-screener', () => ({
  USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')",
  blockedAttachmentReason: () => null,
}))
vi.mock('node:fs/promises', () => ({ default: {
  access: fake.access,
  realpath: async (path: string) => {
    expect(path.startsWith('/synthetic/')).toBe(true)
    return path
  },
  stat: async (path: string) => {
    expect(path.startsWith('/synthetic/')).toBe(true)
    return { isFile: () => true, size: 100 }
  },
} }))
vi.mock('sharp', () => ({ default: (path: string) => {
  expect(path.startsWith('/synthetic/')).toBe(true)
  const image = {
    rotate: () => image, resize: () => image, jpeg: () => image,
    toBuffer: async () => Buffer.from('synthetic image'),
  }
  return image
} }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const generated = { point: 'New point', text: 'NEW', topic_tag: 'test', alt_texts: ['NEW ALT'], needs_review: false, review_reason: '' }
const past = '2026-01-15T11:00:00Z'
const future = '2026-01-15T14:00:00Z'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function draft(text = '', schedule: string | null = null) {
  return Number(db.prepare(`INSERT INTO posts (type, text, status, scheduled_at) VALUES ('post', ?, 'draft', ?)`)
    .run(text, schedule).lastInsertRowid)
}

function claim(id: number) {
  const lease = beginGeneration(id)
  if (!lease.ok) throw new Error(lease.error)
  return lease
}

function expire() {
  vi.setSystemTime(new Date(Date.now() + 31 * 60_000))
}

function asset(name: string, owner: number | null = null, status = owner ? 'reserved' : 'inbox') {
  const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, status, used_by_post_id, screen_state, source_sha256)
    VALUES (?, ?, 'image', ?, ?, 'passed', ?)`)
    .run(name, `/synthetic/${name}`, status, owner, 'a'.repeat(64)).lastInsertRowid)
  const variant = db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path) VALUES (?, ?, ?, ?)`)
    .run(id, 'a'.repeat(64), 'b'.repeat(64), `/synthetic/generated/${name}`)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variant.lastInsertRowid, id)
  return id
}

function attach(id: number, name: string) {
  db.prepare(`INSERT INTO post_media
    (post_id, kind, local_path, generated_path, alt_text, position, asset_id, variant_id, source_sha256, media_sha256)
    SELECT ?, 'image', a.path, v.path, 'OLD ALT', 0, a.id, v.id, a.source_sha256, v.sha256
      FROM media_assets a JOIN media_variants v ON v.id=a.active_variant_id WHERE a.path=?`)
    .run(id, `/synthetic/${name}`)
  db.prepare("UPDATE posts SET media_type='IMAGE' WHERE id=?").run(id)
}

beforeEach(() => {
  fake.ai.mockReset().mockResolvedValue(generated)
  fake.access.mockReset().mockImplementation(async (path) => {
    expect(path.startsWith('/synthetic/generated/')).toBe(true)
  })
  fake.retry.mockReset().mockImplementation((fn) => fn())
  fake.capture.mockReset().mockResolvedValue(undefined)
  fake.verify.mockReset().mockResolvedValue(undefined)
  fake.vision.mockReset().mockResolvedValue(undefined)
})

describe('local generation recovery', () => {
  it.each(['', ' \n\t ', 'KEEP'])('retains text %j, revokes stale locks and clears missed schedules', (text) => {
    const id = draft(text, past)
    const lease = claim(id)
    db.prepare(`UPDATE posts SET error='interrupted', attempt_count=2, reject_reason='old reason',
      content_checked_at=?, publish_checked_at=? WHERE id=?`).run(past, past, id)
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    expect(getPost(id)).toMatchObject({
      text, status: text.trim() ? 'pending' : 'draft', scheduled_at: null,
      generation_token: null, generation_started_at: null, content_revision: lease.revision + 1,
      error: text.trim()
        ? '본문 생성이 중단되어 기존 본문을 보존했습니다. 내용을 확인하거나 다시 생성해 주세요.'
        : '본문 생성이 중단되어 빈 초안으로 복구했습니다. 본문을 다시 생성해 주세요.',
      attempt_count: 0, reject_reason: 'old reason', content_checked_at: past, publish_checked_at: null,
    })
    expect(recoverStuckGeneration()).toBe(0)
  })

  it.each([future, 'invalid', null])('preserves only a valid future schedule (%s)', (schedule) => {
    const id = draft('', schedule)
    claim(id)
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    expect(getPost(id)?.scheduled_at).toBe(schedule === future ? future : null)
  })

  it('releases only unattached reserved assets owned by the recovered post', () => {
    const id = draft('KEEP')
    const other = draft('OTHER')
    asset('orphan.jpg', id)
    asset('attached.jpg', id)
    asset('attached-elsewhere.jpg', id)
    asset('generated-reference.jpg', id)
    asset('used.jpg', id, 'used')
    asset('other-owner.jpg', other)
    asset('unowned.jpg', null, 'reserved')
    attach(id, 'attached.jpg')
    attach(other, 'attached-elsewhere.jpg')
    db.prepare("UPDATE post_media SET generated_path='/synthetic/generated-reference.jpg' WHERE post_id=?").run(other)
    claim(id)
    const attachments = db.prepare('SELECT * FROM post_media').all()
    const before = db.prepare('SELECT * FROM media_assets ORDER BY id').all() as Record<string, unknown>[]
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    expect(db.prepare('SELECT * FROM media_assets ORDER BY id').all()).toEqual(
      before.map((row) => ['orphan.jpg', 'attached-elsewhere.jpg', 'generated-reference.jpg'].includes(row.filename as string)
        ? { ...row, status: 'inbox', used_by_post_id: null } : row),
    )
    expect(db.prepare('SELECT * FROM post_media').all()).toEqual(attachments)
    expect(fake.access).not.toHaveBeenCalled()
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it.each(['bound', 'legacy-local', 'legacy-generated'])('recovers a new slot reservation without changing a rejected post retaining its %s reference', (binding) => {
    const rejected = draft('REJECTED CAPTION')
    const assetId = asset('reusable.jpg', rejected)
    attach(rejected, 'reusable.jpg')
    if (binding !== 'bound') {
      db.prepare('UPDATE post_media SET asset_id=NULL, variant_id=NULL WHERE post_id=?').run(rejected)
    }
    if (binding === 'legacy-generated') {
      db.prepare("UPDATE post_media SET local_path='/synthetic/old.jpg', generated_path='/synthetic/reusable.jpg' WHERE post_id=?")
        .run(rejected)
    }
    db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(rejected)
    db.prepare("UPDATE media_assets SET status='inbox', used_by_post_id=NULL WHERE id=?").run(assetId)
    const history = getPostMedia(rejected)
    const oldPost = getPost(rejected)
    const slot = draft()
    claim(slot)
    db.prepare("UPDATE media_assets SET status='reserved', used_by_post_id=? WHERE id=?").run(slot, assetId)
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    expect(getPost(slot)).toMatchObject({ text: '', status: 'draft', generation_token: null })
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets WHERE id=?').get(assetId))
      .toEqual({ status: 'inbox', used_by_post_id: null })
    expect(getPostMedia(rejected)).toEqual(history)
    expect(getPost(rejected)).toEqual(oldPost)
  })

  it('retains a recovered owner attachment identified by asset ID even when recorded paths differ', () => {
    const id = draft('KEEP')
    asset('attached.jpg', id)
    attach(id, 'attached.jpg')
    db.prepare("UPDATE post_media SET local_path='/synthetic/old-source.jpg', generated_path='/synthetic/old-final.jpg' WHERE post_id=?")
      .run(id)
    const history = getPostMedia(id)
    claim(id)
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
    expect(getPostMedia(id)).toEqual(history)
  })

  it('uses the injected clock and leaves fresh locks, including the exact 30-minute boundary, untouched', () => {
    const id = draft()
    const lease = claim(id)
    expect(getPost(id)?.generation_started_at).toBe(nowIso())
    vi.setSystemTime(new Date(Date.now() + 30 * 60_000))
    const before = getPost(id)
    expect(generationIsCurrent(id, lease.token, lease.revision)).toBe(true)
    expect(recoverStuckGeneration()).toBe(0)
    expect(getPost(id)).toEqual(before)
    vi.setSystemTime(new Date(Date.now() + 1))
    expect(generationIsCurrent(id, lease.token, lease.revision)).toBe(false)
    expect(recoverStuckGeneration()).toBe(1)
  })

  it('honors a custom recovery threshold', () => {
    claim(draft())
    vi.setSystemTime(new Date(Date.now() + 11 * 60_000))
    expect(recoverStuckGeneration()).toBe(0)
    expect(recoverStuckGeneration(10)).toBe(1)
  })

  it.each([null, 'invalid', future])('recovers start time %s using an old updated_at', (started) => {
    const id = draft('KEEP')
    const lease = claim(id)
    db.prepare('UPDATE posts SET generation_started_at=?, updated_at=? WHERE id=?').run(started, past, id)
    expect(generationIsCurrent(id, lease.token, lease.revision)).toBe(false)
    endGeneration(id, lease.token, lease.revision)
    expect(getPost(id)?.generation_token).toBe(lease.token)
    expect(recoverStuckGeneration()).toBe(1)
    expect(getPost(id)).toMatchObject({
      text: 'KEEP', status: 'pending', generation_token: null, generation_started_at: null,
      content_revision: lease.revision + 1, content_checked_at: null,
    })
    expect(generationIsCurrent(id, lease.token, lease.revision)).toBe(false)
  })

  it.each([null, 'invalid', future])('gives start time %s a full grace period from updated_at', (started) => {
    const id = draft()
    const lease = claim(id)
    db.prepare('UPDATE posts SET generation_started_at=?, updated_at=? WHERE id=?').run(started, nowIso(), id)
    const before = getPost(id)
    expect(generationIsCurrent(id, lease.token, lease.revision)).toBe(false)
    expect(recoverStuckGeneration()).toBe(0)
    vi.setSystemTime(new Date(Date.now() + 30 * 60_000))
    expect(recoverStuckGeneration()).toBe(0)
    expect(getPost(id)).toEqual(before)
    expect(logWarn).not.toHaveBeenCalled()
    vi.setSystemTime(new Date(Date.now() + 1))
    expect(recoverStuckGeneration()).toBe(1)
  })

  it('does not replace a valid fresh start time with an older updated_at', () => {
    const id = draft()
    const lease = claim(id)
    db.prepare('UPDATE posts SET updated_at=? WHERE id=?').run(past, id)
    const before = getPost(id)
    expect(generationIsCurrent(id, lease.token, lease.revision)).toBe(true)
    expect(recoverStuckGeneration()).toBe(0)
    expect(getPost(id)).toEqual(before)
  })

  it.each(['invalid', future])('leaves locks with unusable fallback %s for manual checking', (updated) => {
    const id = draft()
    claim(id)
    asset('orphan.jpg', id)
    db.prepare('UPDATE posts SET generation_started_at=NULL, updated_at=? WHERE id=?').run(updated, id)
    const before = getPost(id)
    expect(recoverStuckGeneration()).toBe(0)
    expect(getPost(id)).toEqual(before)
    expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'reserved' })
    expect(logWarn).toHaveBeenCalledExactlyOnceWith('generator', expect.stringContaining('수동 확인'),
      { recovered: 0, manualCheck: 1 })
  })

  it('logs one count summary only after recovery commits, not on a no-op pass', () => {
    claim(draft())
    claim(draft('KEEP'))
    expire()
    vi.mocked(logWarn).mockImplementationOnce(() => {
      expect(db.inTransaction).toBe(false)
      expect(db.prepare('SELECT id FROM posts WHERE generation_token IS NOT NULL').all()).toEqual([])
    })
    expect(recoverStuckGeneration()).toBe(2)
    expect(logWarn).toHaveBeenCalledExactlyOnceWith('generator', expect.any(String), { recovered: 2, manualCheck: 0 })
    expect(recoverStuckGeneration()).toBe(0)
    expect(logWarn).toHaveBeenCalledTimes(1)
  })

  it.each(['publishing', 'published', 'uncertain', 'legacy-container'])('never recovers %s', (state) => {
    const id = draft('KEEP')
    const lease = claim(id)
    asset('reserved.jpg', id)
    if (state === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(id)
    else if (state === 'legacy-container') db.prepare("UPDATE posts SET threads_container_id='legacy' WHERE id=?").run(id)
    else db.prepare('UPDATE posts SET status=? WHERE id=?').run(state, id)
    const before = getPost(id)
    expire()
    expect(recoverStuckGeneration()).toBe(0)
    endGeneration(id, lease.token, lease.revision)
    expect(getPost(id)).toEqual(before)
    expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'reserved' })
  })

  it('rolls back the reclaim if reservation cleanup fails', () => {
    const id = draft()
    claim(id)
    asset('orphan.jpg', id)
    const before = getPost(id)
    db.exec(`CREATE TRIGGER fail_release BEFORE UPDATE ON media_assets
      BEGIN SELECT RAISE(ABORT, 'Synthetic cleanup failure'); END`)
    expire()
    expect(() => recoverStuckGeneration()).toThrow('Synthetic cleanup failure')
    expect(getPost(id)).toEqual(before)
    expect(logWarn).not.toHaveBeenCalled()
  })
})

describe('late generation fences', () => {
  it.each(['resolve', 'reject'])('old AI %s and finally cannot change a new owner or its reservations', async (settle) => {
    const id = draft('', past)
    asset('photo.jpg')
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const operation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    const next = claim(id)
    await reserveAssets(id, 1, 'image', () => generationIsCurrent(id, next.token, next.revision))
    db.prepare("UPDATE posts SET text='NEW OWNER' WHERE id=?").run(id)
    attach(id, 'photo.jpg')
    const before = getPost(id)
    const attachments = getPostMedia(id)
    if (settle === 'resolve') ai.resolve(generated)
    else ai.reject(new Error('Late failure'))
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toEqual(before)
    expect(getPostMedia(id)).toEqual(attachments)
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get())
      .toEqual({ status: 'reserved', used_by_post_id: id })
  })

  it.each([false, true])('late regeneration cannot replace retained text or release attached assets after recovery (reacquired=%s)', async (reacquired) => {
    const id = draft('KEEP')
    asset('photo.jpg', id)
    attach(id, 'photo.jpg')
    if (reacquired) db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const operation = regeneratePost(id)
    await vi.advanceTimersByTimeAsync(0)
    expire()
    expect(recoverStuckGeneration()).toBe(1)
    const before = getPost(id)
    ai.resolve(generated)
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toEqual(before)
    expect(getPostMedia(id)[0].alt_text).toBe('OLD ALT')
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
  })

  it.each(['expired', 'recovered', 'new-owner'])('late reservation cannot claim with a %s lease', async (state) => {
    const id = draft('', past)
    asset('one.jpg')
    asset('two.jpg')
    const lookup = deferred<void>()
    fake.access.mockImplementation(() => lookup.promise)
    const operation = generateNewPost({ slotPostId: id, media: 1 })
    expect(fake.access).toHaveBeenCalledTimes(2)
    expire()
    if (state !== 'expired') expect(recoverStuckGeneration()).toBe(1)
    if (state === 'new-owner') claim(id)
    const before = getPost(id)
    lookup.resolve()
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toEqual(before)
    expect(db.prepare("SELECT * FROM media_assets WHERE status='reserved'").all()).toEqual([])
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it('evaluates an optional reservation guard inside the transaction; manual reservations still work', async () => {
    const id = draft()
    asset('photo.jpg')
    const guard = vi.fn(() => {
      expect(db.inTransaction).toBe(true)
      return false
    })
    expect(await reserveAssets(id, 1, 'image', guard)).toEqual([])
    expect(guard).toHaveBeenCalledOnce()
    expect(await reserveAssets(id, 1, 'image')).toHaveLength(1)
  })

  it('revision fencing prevents even a matching-token finally from unlocking changed content', () => {
    const id = draft()
    const lease = claim(id)
    db.prepare('UPDATE posts SET content_revision=content_revision+1 WHERE id=?').run(id)
    endGeneration(id, lease.token, lease.revision)
    expect(getPost(id)?.generation_token).toBe(lease.token)
  })

  it('an expired AI callback cannot start a length retry or clear the lock before recovery', async () => {
    const id = draft('', past)
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const operation = generateNewPost({ slotPostId: id })
    await vi.advanceTimersByTimeAsync(0)
    const before = getPost(id)
    expire()
    ai.resolve({ ...generated, text: 'x'.repeat(600) })
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expect(getPost(id)).toEqual(before)
    expect(recoverStuckGeneration()).toBe(1)
  })

  it('an expired vision lookup cannot start AI, and cleanup remains available to recovery', async () => {
    const id = draft()
    asset('photo.jpg')
    const lookup = deferred<void>()
    fake.capture.mockReturnValueOnce(lookup.promise)
    const operation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.capture).toHaveBeenCalledTimes(1)
    expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'reserved' })
    expire()
    lookup.resolve()
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPost(id)?.generation_token).not.toBeNull()
    expect(recoverStuckGeneration()).toBe(1)
    expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'inbox' })
  })

  it('a delayed API retry rechecks the lease before calling AI again', async () => {
    const id = draft()
    fake.ai.mockRejectedValueOnce(new Error('Retryable failure'))
    fake.retry.mockImplementationOnce(async (fn) => {
      try { return await fn() } catch { expire(); return fn() }
    })
    expect(await generateNewPost({ slotPostId: id })).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expect(recoverStuckGeneration()).toBe(1)
  })

  it.each(['new', 'regenerate'])('successful %s atomically records content checking and clears publish checking', async (mode) => {
    const id = draft(mode === 'new' ? '' : 'OLD')
    db.prepare(`UPDATE posts SET content_checked_at=?, publish_checked_at=?, error='old interruption',
      reject_reason='user feedback' WHERE id=?`).run(past, past, id)
    const outcome = mode === 'new' ? await generateNewPost({ slotPostId: id }) : await regeneratePost(id)
    expect(outcome).toMatchObject({ ok: true })
    expect(getPost(id)).toMatchObject({
      text: 'NEW', generation_token: null, content_checked_at: nowIso(), publish_checked_at: null,
      error: null, reject_reason: 'user feedback',
    })
  })

  it.each(['new', 'regenerate'])('failed %s attachment commit rolls back both check timestamps', async (mode) => {
    const text = mode === 'new' ? '' : 'OLD'
    const id = draft(text)
    asset('photo.jpg', mode === 'new' ? null : id)
    if (mode === 'regenerate') attach(id, 'photo.jpg')
    db.prepare(`UPDATE posts SET content_checked_at=?, publish_checked_at=?, error='old interruption'
      WHERE id=?`).run(past, past, id)
    db.exec(`CREATE TRIGGER fail_media BEFORE ${mode === 'new' ? 'INSERT' : 'UPDATE'} ON post_media
      BEGIN SELECT RAISE(ABORT, 'Synthetic media failure'); END`)
    const outcome = mode === 'new' ? await generateNewPost({ slotPostId: id, media: 1 }) : await regeneratePost(id)
    expect(outcome).toMatchObject({ ok: false, error: 'Synthetic media failure' })
    expect(getPost(id)).toMatchObject({ text, content_checked_at: past, publish_checked_at: past, error: 'old interruption' })
  })
})

describe('whole-operation deadlines', () => {
  it.each([
    ['new', 'reservation'], ['new', 'vision'], ['new', 'AI'], ['new', 'final-verification'],
    ['regenerate', 'vision'], ['regenerate', 'AI'],
  ])('settles %s hung at %s at the claimed lease deadline and permits fresh generation', async (mode, stage) => {
    // Stored leases have second precision, so the timer must not start a fresh 30 minutes here.
    vi.setSystemTime(new Date('2026-01-15T12:00:00.500Z'))
    const id = draft(mode === 'new' ? '' : 'KEEP', past)
    asset('photo.jpg', mode === 'new' ? null : id)
    if (mode === 'regenerate') attach(id, 'photo.jpg')
    if (stage === 'reservation') asset('second.jpg')
    const lookup = deferred<void>()
    const ai = deferred<typeof generated>()
    if (stage === 'AI') fake.ai.mockReturnValueOnce(ai.promise)
    else if (stage === 'final-verification') fake.verify.mockReturnValueOnce(lookup.promise)
    else if (stage === 'reservation') fake.access.mockImplementation(() => lookup.promise)
    else if (mode === 'new') fake.capture.mockReturnValueOnce(lookup.promise)
    else fake.vision.mockReturnValueOnce(lookup.promise)
    const operation = mode === 'new' ? generateNewPost({ slotPostId: id, media: 1 }) : regeneratePost(id)
    const lease = getPost(id)!
    let settled = false
    void operation.then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.ai).toHaveBeenCalledTimes(stage === 'AI' || stage === 'final-verification' ? 1 : 0)
    if (stage === 'reservation') expect(fake.access).toHaveBeenCalledTimes(2)
    if (stage === 'vision') expect(mode === 'new' ? fake.capture : fake.vision).toHaveBeenCalledTimes(1)
    if (stage === 'final-verification') expect(fake.verify).toHaveBeenCalledTimes(1)
    const remaining = Date.parse(lease.generation_started_at!) + 30 * 60_000 + 1 - Date.now()
    await vi.advanceTimersByTimeAsync(remaining - 1)
    expect(settled).toBe(false)
    expect(generationIsCurrent(id, lease.generation_token!, lease.content_revision)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    expect(await operation).toMatchObject({ ok: false, skipped: true, error: expect.stringContaining('제한 시간') })
    expect(getPost(id)).toMatchObject({
      text: mode === 'new' ? '' : 'KEEP', status: mode === 'new' ? 'draft' : 'pending',
      generation_token: null, scheduled_at: null, content_revision: lease.content_revision + 1,
      error: expect.stringContaining('본문 생성이 중단'),
    })
    expect(db.prepare("SELECT status FROM media_assets WHERE filename='photo.jpg'").get())
      .toEqual({ status: mode === 'new' ? 'inbox' : 'reserved' })
    expect(vi.getTimerCount()).toBe(0)

    fake.access.mockReset().mockResolvedValue(undefined)
    const next = mode === 'new' ? await generateNewPost({ slotPostId: id }) : await regeneratePost(id)
    expect(next).toMatchObject({ ok: true })
    expect(getPost(id)).toMatchObject({ text: 'NEW', error: null, generation_token: null })
    expect(vi.getTimerCount()).toBe(0)
    // The original lookup/AI promises deliberately never settle.
  })

  it('bounds creation of a temporary draft before any await without requiring a preexisting slot', async () => {
    fake.ai.mockReturnValueOnce(new Promise(() => {}))
    const operation = generateNewPost()
    const row = db.prepare('SELECT id, generation_token FROM posts').get() as { id: number; generation_token: string }
    expect(row.generation_token).toEqual(expect.any(String))
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1)
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(getPost(row.id)).toMatchObject({ status: 'draft', text: '', generation_token: null })
  })

  it.each([
    ['new', 'resolve'], ['new', 'reject'], ['regenerate', 'resolve'], ['regenerate', 'reject'],
  ])('late %s AI %s after timeout cannot overwrite or unlock a fresh owner', async (mode, settle) => {
    const id = draft(mode === 'new' ? '' : 'KEEP')
    asset('photo.jpg', mode === 'new' ? null : id)
    if (mode === 'regenerate') {
      attach(id, 'photo.jpg')
      db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    }
    db.prepare("UPDATE posts SET reject_reason='user feedback' WHERE id=?").run(id)
    const oldAI = deferred<typeof generated>()
    const newAI = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(oldAI.promise).mockReturnValueOnce(newAI.promise)
    const run = () => mode === 'new' ? generateNewPost({ slotPostId: id, media: 1 }) : regeneratePost(id)
    const oldOperation = run()
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1)
    expect(await oldOperation).toMatchObject({ ok: false, skipped: true })
    const nextOperation = run()
    await vi.advanceTimersByTimeAsync(0)
    const before = getPost(id)
    const media = getPostMedia(id)
    const reserved = db.prepare('SELECT * FROM media_assets').all()
    expect(before?.generation_token).toEqual(expect.any(String))
    if (settle === 'resolve') oldAI.resolve({ ...generated, text: 'LATE' })
    else oldAI.reject(new Error('Late AI failure'))
    await vi.advanceTimersByTimeAsync(0)
    expect(getPost(id)).toEqual(before)
    expect(getPostMedia(id)).toEqual(media)
    expect(db.prepare('SELECT * FROM media_assets').all()).toEqual(reserved)
    newAI.resolve(generated)
    expect(await nextOperation).toMatchObject({ ok: true })
    expect(getPost(id)).toMatchObject({ text: 'NEW', error: null, reject_reason: 'user feedback', generation_token: null })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('late filesystem reservation after timeout cannot claim an extra asset or unlock the next generation', async () => {
    const id = draft()
    asset('one.jpg')
    asset('two.jpg')
    const lookup = deferred<void>()
    fake.access.mockImplementation(() => lookup.promise)
    const oldOperation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1)
    expect(await oldOperation).toMatchObject({ ok: false, skipped: true })
    fake.access.mockReset().mockResolvedValue(undefined)
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const nextOperation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(0)
    const before = getPost(id)
    const assets = db.prepare('SELECT * FROM media_assets').all()
    expect(db.prepare("SELECT id FROM media_assets WHERE status='reserved'").all()).toHaveLength(1)
    lookup.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(getPost(id)).toEqual(before)
    expect(db.prepare('SELECT * FROM media_assets').all()).toEqual(assets)
    ai.resolve(generated)
    expect(await nextOperation).toMatchObject({ ok: true })
  })

  it('settles and logs cleanup failure instead of waiting indefinitely for hung AI', async () => {
    const id = draft()
    asset('photo.jpg')
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    db.exec(`CREATE TRIGGER fail_timeout_release BEFORE UPDATE ON media_assets WHEN NEW.status='inbox'
      BEGIN SELECT RAISE(ABORT, 'Synthetic cleanup failure'); END`)
    const operation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(0)
    const before = getPost(id)
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1)
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(logWarn).toHaveBeenCalledWith('generator', expect.stringContaining('복구 실패'),
      expect.objectContaining({ postId: id, error: expect.any(Error) }))
    expect(getPost(id)).toEqual(before)
    ai.resolve(generated)
    await vi.advanceTimersByTimeAsync(0)
    expect(getPost(id)).toEqual(before)
    expect(vi.getTimerCount()).toBe(0)
  })
})
