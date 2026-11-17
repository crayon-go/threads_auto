import { createHash } from 'node:crypto'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, db } from './setup'
import { approvePost, createDraft, deleteDraft, rejectPost } from '../src/lib/services/composer'
import { getPost, getPostMedia } from '../src/lib/services/queue'
import { mediaBindingError } from '../src/lib/services/media-bindings'
import { MediaIntegrityError, verifyPostMedia } from '../src/lib/services/media-integrity'
import { publishPost, setMediaUrlResolver } from '../src/lib/services/publisher'
import { generateNewPost } from '../src/lib/services/content-generator'
import { enqueueNextAutoVariation, enqueueVariation, variationProgress } from '../src/lib/services/variation-queue'
import { queueVariation, refineVariation, selectVariant } from '../src/app/media/actions'
import type { MediaAssetRow, VariationOutcome } from '../src/lib/services/media-manager'

const fake = vi.hoisted(() => ({
  bytes: new Map<string, Buffer>(),
  reads: [] as string[],
  forbidden: [] as string[],
  ensure: vi.fn<(asset: MediaAssetRow, opts?: { force?: boolean; signal?: AbortSignal; refine?: { baseVariantId: number; guide: string } }) => Promise<VariationOutcome>>(),
  cleanup: vi.fn<() => Promise<void>>(),
  screen: vi.fn(async () => ({})),
  ai: vi.fn(),
}))

// Bridge the fail-closed aliases, keeping the DB/ownership/queue implementations real.
vi.mock('@/lib/services/media-manager', async () => import('../src/lib/services/media-manager'))
vi.mock('@/lib/services/variation-queue', async () => import('../src/lib/services/variation-queue'))
vi.mock('@/lib/services/media-variants', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/services/media-variants')>(),
  ensureVariation: fake.ensure,
}))
vi.mock('@/lib/services/media-screener', () => ({
  USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')",
  blockedAttachmentReason: () => null,
  screenAsset: fake.screen,
}))
vi.mock('@/lib/media/file-hash', async () => import('../src/lib/media/file-hash'))
vi.mock('@/lib/media/paths', async () => import('../src/lib/media/paths'))
vi.mock('@/lib/media/spec', async () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/persona-face', () => import('../src/lib/media/persona-face'))
vi.mock('@/lib/media/image-prep', async () => import('../src/lib/media/image-prep'))
vi.mock('@/lib/clients/azure-image', () => ({ isAzureImageConfigured: () => true }))
vi.mock('@/lib/clients/claude', () => ({
  ClaudeNotConfiguredError: class extends Error {},
  isClaudeConfigured: () => true,
  generateStructured: fake.ai,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  createReadStream: (p: string) => {
    fake.reads.push(p)
    const bytes = fake.bytes.get(p)
    if (!bytes) throw new Error('Missing synthetic stream')
    return Readable.from([bytes.subarray(0, 3), bytes.subarray(3)])
  },
}))
vi.mock('node:fs/promises', () => ({
  default: new Proxy({
    access: async (p: string) => { if (!fake.bytes.has(p)) throw new Error('Missing synthetic file') },
    realpath: async (p: string) => { if (!fake.bytes.has(p)) throw new Error('Missing synthetic file'); return p },
    stat: async (p: string) => {
      const bytes = fake.bytes.get(p)
      if (!bytes) throw new Error('Missing synthetic file')
      return { isFile: () => true, size: bytes.length }
    },
    readFile: async (p: string) => {
      const bytes = fake.bytes.get(p)
      if (!bytes) throw new Error('Missing synthetic file')
      return Buffer.from(bytes)
    },
  }, {
    get(target, key) {
      if (key in target) return target[key as keyof typeof target]
      return () => {
        fake.forbidden.push(String(key))
        throw new Error(`Forbidden filesystem operation: ${String(key)}`)
      }
    },
  }),
}))
vi.mock('sharp', () => ({ default: (bytes: Buffer) => {
  if (!Buffer.isBuffer(bytes)) throw new Error('Decoder accepts in-memory bytes only')
  const image = {
    metadata: async () => ({ format: 'png', width: 640, height: 480 }),
    stats: async () => ({}),
    rotate: () => image,
    raw: () => image,
    toBuffer: async () => ({ data: bytes, info: { width: 640, height: 480 } }),
  }
  return image
} }))

const root = path.join(process.cwd(), 'media')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
let previousQueue: typeof globalThis.__threadsAutoVariationQueue

function asset(id: number): MediaAssetRow {
  return db.prepare('SELECT * FROM media_assets WHERE id=?').get(id) as MediaAssetRow
}

function addAsset(name: string, withVariant = true): number {
  const source = path.join(root, 'inbox', `${name}.png`)
  const bytes = Buffer.from(`synthetic source: ${name}`)
  fake.bytes.set(source, bytes)
  const id = Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,screen_state,source_sha256)
    VALUES (?,?,'image',?,'passed',?)`).run(`${name}.png`, source, bytes.length, hash(bytes)).lastInsertRowid)
  if (withVariant) addVariant(id, 'first')
  return id
}

function addVariant(id: number, name: string): number {
  const final = path.join(root, 'generated', `asset-${id}-${name}.png`)
  const bytes = Buffer.from(`synthetic final: ${id}/${name}`)
  fake.bytes.set(final, bytes)
  const variantId = Number(db.prepare('INSERT INTO media_variants(asset_id,source_sha256,sha256,path) VALUES (?,?,?,?)')
    .run(id, asset(id).source_sha256, hash(bytes), final).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variantId, id)
  return variantId
}

function draft(ids: number[] = [], status: 'pending' | 'approved' | 'draft' = 'pending'): number {
  const result = createDraft({ text: 'Synthetic caption', media_type: ids.length > 1 ? 'CAROUSEL' : ids.length ? 'IMAGE' : 'TEXT' },
    { forceStatus: status })
  if (!result.ok) throw new Error(result.error)
  for (const [position, id] of ids.entries()) {
    db.prepare(`INSERT INTO post_media(post_id,asset_id,variant_id,kind,local_path,generated_path,
      source_sha256,media_sha256,alt_text,r2_key,r2_url,position)
      SELECT ?,a.id,v.id,a.kind,a.path,v.path,a.source_sha256,COALESCE(v.sha256,a.source_sha256),
        'old alt','old key','old url',? FROM media_assets a
        LEFT JOIN media_variants v ON v.id=a.active_variant_id WHERE a.id=?`).run(result.id, position, id)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(result.id, id)
  }
  return result.id
}

beforeEach(() => {
  previousQueue = globalThis.__threadsAutoVariationQueue
  delete globalThis.__threadsAutoVariationQueue
  fake.bytes.clear()
  fake.reads.length = 0
  fake.forbidden.length = 0
  fake.ensure.mockReset().mockResolvedValue({ status: 'cancelled' })
  fake.cleanup.mockReset().mockResolvedValue(undefined)
  fake.ai.mockReset().mockImplementation(() => {
    fake.forbidden.push('paid caption generation')
    throw new Error('Caption generation must not run')
  })
  for (const [key, value] of Object.entries({ active_hours_start: 0, active_hours_end: 24,
    posts_per_day_max: 10, image_variation_prompt: 'Synthetic variation prompt' })) {
    db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run(key, JSON.stringify(value))
  }
  setMediaUrlResolver(async (postId) => ({
    urls: getPostMedia(postId).map((row) => ({ kind: row.kind, url: `https://example.invalid/media/${row.id}` })),
    cleanup: fake.cleanup,
  }))
})

afterEach(() => {
  expect(variationProgress().jobs).toEqual([])
  globalThis.__threadsAutoVariationQueue = previousQueue
  expect(fake.forbidden).toEqual([])
})

describe('composer and media ownership', () => {
  it('rejects with bindings intact and releases only this post\'s reserved assets', () => {
    const ids = ['owned', 'foreign', 'used'].map((name) => addAsset(name))
    const id = draft(ids, 'approved')
    const other = draft()
    db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(other, ids[1])
    db.prepare("UPDATE media_assets SET status='used' WHERE id=?").run(ids[2])
    const media = getPostMedia(id)
    const protectedAssets = ids.slice(1).map(asset)
    expect(rejectPost(id, 'Not this caption', 0)).toEqual({ ok: true })
    expect(getPost(id)).toMatchObject({ status: 'rejected', content_revision: 1, reject_reason: 'Not this caption' })
    expect(asset(ids[0])).toMatchObject({ status: 'inbox', used_by_post_id: null })
    expect(ids.slice(1).map(asset)).toEqual(protectedAssets)
    expect(getPostMedia(id)).toEqual(media)
  })

  it('releases reservations before deletion can SET NULL the owner and cascades only draft bindings', () => {
    const owned = addAsset('delete-owned')
    const id = draft([owned], 'draft')
    const variant = asset(owned).active_variant_id
    db.exec(`CREATE TRIGGER require_release_before_delete BEFORE DELETE ON posts
      WHEN EXISTS (SELECT 1 FROM media_assets WHERE used_by_post_id=OLD.id AND status='reserved')
      BEGIN SELECT RAISE(ABORT, 'owner would be lost before release'); END`)
    expect(deleteDraft(id, 0)).toEqual({ ok: true })
    expect(getPost(id)).toBeUndefined()
    expect(getPostMedia(id)).toEqual([])
    expect(asset(owned)).toMatchObject({ status: 'inbox', used_by_post_id: null, active_variant_id: variant })
    expect(db.prepare('SELECT id FROM media_variants').all()).toEqual([{ id: variant }])
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('reapproves a rejected carousel by reacquiring every available bound asset', async () => {
    const ids = [addAsset('first'), addAsset('second')]
    const id = draft(ids, 'approved')
    const media = getPostMedia(id)
    expect(rejectPost(id).ok).toBe(true)
    await expect(verifyPostMedia(id, { allowAvailable: true })).resolves.toBeUndefined()
    expect(approvePost(id, 1)).toEqual({ ok: true })
    expect(ids.map(asset)).toEqual(ids.map((assetId) => expect.objectContaining({ id: assetId, status: 'reserved', used_by_post_id: id })))
    expect(getPost(id)).toMatchObject({ status: 'approved', content_revision: 1, attempt_count: 0 })
    expect(getPostMedia(id)).toEqual(media)
    await expect(verifyPostMedia(id)).resolves.toBeUndefined()
  })

  it.each(['foreign owner', 'used', 'deleted'])('does not partially reacquire when the second attachment has %s', (conflict) => {
    const ids = [addAsset('available'), addAsset('conflict')]
    const id = draft(ids, 'approved')
    expect(rejectPost(id).ok).toBe(true)
    if (conflict === 'foreign owner') db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(draft(), ids[1])
    if (conflict === 'used') db.prepare("UPDATE media_assets SET status='used' WHERE id=?").run(ids[1])
    if (conflict === 'deleted') db.prepare('UPDATE media_assets SET deleted_at=? WHERE id=?').run(new Date().toISOString(), ids[1])
    const before = ids.map(asset)
    const post = getPost(id)
    const media = getPostMedia(id)
    expect(approvePost(id, 1).ok).toBe(false)
    expect(ids.map(asset)).toEqual(before)
    expect(getPost(id)).toEqual(post)
    expect(getPostMedia(id)).toEqual(media)
  })

  it('rolls back the first reacquisition if the second reservation write conflicts', () => {
    const ids = [addAsset('available'), addAsset('write-conflict')]
    const id = draft(ids, 'approved')
    expect(rejectPost(id).ok).toBe(true)
    db.exec(`CREATE TRIGGER conflict_second BEFORE UPDATE ON media_assets
      WHEN OLD.id=${ids[1]} AND NEW.status='reserved' BEGIN SELECT RAISE(IGNORE); END`)
    const before = ids.map(asset)
    const post = getPost(id)
    expect(() => approvePost(id, 1)).toThrow()
    expect(ids.map(asset)).toEqual(before)
    expect(getPost(id)).toEqual(post)
  })
})

describe('publisher with real binding and byte verification', () => {
  it('rejects changed physical fake bytes despite consistent DB hashes, before any hosting or API call', async () => {
    const owned = addAsset('tampered')
    const id = draft([owned], 'approved')
    const media = getPostMedia(id)
    await expect(verifyPostMedia(id)).resolves.toBeUndefined()
    fake.reads.length = 0
    fake.bytes.set(media[0].generated_path!, Buffer.from('different bytes at the exact same path'))
    expect(mediaBindingError(id)).toBeNull()
    await expect(verifyPostMedia(id)).rejects.toBeInstanceOf(MediaIntegrityError)
    const host = vi.fn(async () => { throw new Error('Must not host changed bytes') })
    setMediaUrlResolver(host)
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(fake.reads).toContain(media[0].local_path)
    expect(fake.reads).toContain(media[0].generated_path)
    expect(host).not.toHaveBeenCalled()
    expect(api.getPublishingLimit).not.toHaveBeenCalled()
    expect(api.createContainer).not.toHaveBeenCalled()
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(getPost(id)).toMatchObject({ status: 'pending', content_revision: 1, attempt_count: 0 })
    expect(asset(owned)).toMatchObject({ status: 'reserved', used_by_post_id: id })
    expect(getPostMedia(id)).toEqual(media)
  })

  it('commits final failure and release before awaiting cleanup, never freeing a concurrent reapproval later', async () => {
    const owned = addAsset('failed')
    const id = draft([owned], 'approved')
    api.publishContainer.mockRejectedValueOnce(new api.ThreadsApiError('Definite content rejection', 400))
    let finishCleanup!: () => void
    fake.cleanup.mockImplementationOnce(() => new Promise<void>((resolve) => { finishCleanup = resolve }))
    const publishing = publishPost(id)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fake.cleanup).toHaveBeenCalledTimes(1)
    expect(getPost(id)).toMatchObject({ threads_container_id: null, container_fingerprint: null })
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 0 })
    expect(asset(owned)).toMatchObject({ status: 'inbox', used_by_post_id: null })
    const media = getPostMedia(id)
    try {
      expect(approvePost(id, 0)).toEqual({ ok: true })
      expect(asset(owned)).toMatchObject({ status: 'reserved', used_by_post_id: id })
    } finally {
      finishCleanup()
    }
    expect(await publishing).toMatchObject({ ok: false, retryable: false })
    expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0 })
    expect(asset(owned)).toMatchObject({ status: 'reserved', used_by_post_id: id })
    expect(getPostMedia(id)).toEqual(media)
    await expect(verifyPostMedia(id)).resolves.toBeUndefined()
  })

  it('preserves ownership and bindings when a sent publish has an unknown outcome', async () => {
    const owned = addAsset('unknown')
    const id = draft([owned], 'approved')
    api.publishContainer.mockRejectedValueOnce(new Error('Response lost after send'))
    const publishing = publishPost(id)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await publishing).toMatchObject({ ok: false, retryable: false })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1 })
    const media = getPostMedia(id)
    expect(media).toHaveLength(1)
    expect(asset(owned)).toMatchObject({ status: 'reserved', used_by_post_id: id })
    expect(approvePost(id).ok).toBe(false)
    expect(rejectPost(id).ok).toBe(false)
    expect(deleteDraft(id).ok).toBe(false)
    expect(getPostMedia(id)).toEqual(media)
    expect(fake.cleanup).not.toHaveBeenCalled()
  })
})

describe('variation queue, binding and recovery', () => {
  it.each(['created', 'cached'] as const)('%s rebinds unpublished rows to the new active variant, invalidating approval but retaining published history', async (status) => {
    const owned = addAsset('queue', false)
    const pending = draft([owned])
    const approved = draft([owned], 'approved')
    db.prepare(`UPDATE posts SET threads_container_id='old-container',container_fingerprint='old-fingerprint',
      publish_checked_at='old-check',content_revision=4 WHERE id=?`).run(approved)
    const postedUnbound = draft([owned])
    db.prepare("UPDATE posts SET status='published' WHERE id=?").run(postedUnbound)
    const chosenVariant = addVariant(owned, 'chosen')
    const chosen = draft([owned])
    const posted = draft([owned])
    db.prepare("UPDATE posts SET status='published' WHERE id=?").run(posted)
    db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(approved, owned)
    const preserved = [posted, postedUnbound].map((id) => ({ post: getPost(id), media: getPostMedia(id) }))
    const active = addVariant(owned, 'active')
    const registry = db.prepare('SELECT * FROM media_variants ORDER BY id').all()
    const files = new Map(fake.bytes)
    const final = path.join(root, 'generated', `asset-${owned}-active.png`)
    fake.ensure.mockResolvedValueOnce({ status, path: final })
    expect(enqueueVariation(owned)).toMatchObject({ ok: true, started: false, queued: 1 })
    expect(fake.ensure).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    expect(fake.ensure).toHaveBeenCalledTimes(1)
    expect(variationProgress()).toMatchObject({ jobs: [], recent: [{ assetId: owned, ok: true }] })
    for (const id of [pending, approved, chosen]) {
      expect(getPostMedia(id)[0]).toMatchObject({ asset_id: owned, variant_id: active, generated_path: final,
        source_sha256: asset(owned).source_sha256, media_sha256: hash(fake.bytes.get(final)!),
        alt_text: null, r2_key: null, r2_url: null })
      expect(getPost(id)).toMatchObject({ status: 'pending', content_revision: id === approved ? 5 : 1,
        threads_container_id: null, container_fingerprint: null, publish_checked_at: null, text: 'Synthetic caption' })
    }
    expect([posted, postedUnbound].map((id) => ({ post: getPost(id), media: getPostMedia(id) }))).toEqual(preserved)
    expect(getPostMedia(posted)[0].variant_id).toBe(chosenVariant)
    expect(getPost(chosen)?.error).toContain('최종 사진이 바뀌었습니다')
    expect(db.prepare('SELECT * FROM media_variants ORDER BY id').all()).toEqual(registry)
    expect(fake.bytes).toEqual(files)
    await expect(verifyPostMedia(approved)).resolves.toBeUndefined()
  })

  it('does not treat a returned path or a stale-source registry row as verified active-variant evidence', async () => {
    const owned = addAsset('unverified', false)
    const id = draft([owned], 'approved')
    const post = getPost(id)
    const media = getPostMedia(id)
    const final = path.join(root, 'generated', `asset-${owned}-unverified.png`)
    fake.ensure.mockResolvedValue({ status: 'cached', path: final })
    expect(enqueueVariation(owned).ok).toBe(true)
    await vi.runAllTimersAsync()
    expect(getPost(id)).toEqual(post)
    expect(getPostMedia(id)).toEqual(media)
    const variant = addVariant(owned, 'unverified')
    db.prepare('UPDATE media_variants SET source_sha256=? WHERE id=?').run(hash(Buffer.from('obsolete source')), variant)
    expect(enqueueVariation(owned).ok).toBe(true)
    await vi.runAllTimersAsync()
    expect(fake.ensure).toHaveBeenCalledTimes(2)
    expect(getPost(id)).toEqual(post)
    expect(getPostMedia(id)).toEqual(media)
  })

  it('defers a missing-variant generation request until its real source lease and temporary reservation are released', async () => {
    const owned = addAsset('missing', false)
    const id = draft([], 'draft')
    db.prepare("UPDATE posts SET text='' WHERE id=?").run(id)
    fake.ensure.mockImplementationOnce(async (row) => {
      expect(row.id).toBe(owned)
      expect(getPost(id)).toMatchObject({ generation_token: null, generation_started_at: null, text: '' })
      expect(asset(owned)).toMatchObject({ status: 'inbox', used_by_post_id: null })
      expect(db.prepare('SELECT id FROM posts WHERE generation_token IS NOT NULL').all()).toEqual([])
      return { status: 'cancelled' }
    })
    const generating = generateNewPost({ slotPostId: id, media: 1 })
    expect(getPost(id)?.generation_token).toEqual(expect.any(String))
    expect(await generating).toMatchObject({ ok: false, skipped: true })
    expect(fake.ensure).not.toHaveBeenCalled()
    expect(variationProgress().jobs).toMatchObject([{ assetId: owned, state: 'queued' }])
    expect(getPostMedia(id)).toEqual([])
    await vi.runAllTimersAsync()
    expect(fake.ensure).toHaveBeenCalledTimes(1)
    expect(variationProgress()).toMatchObject({ jobs: [], recent: [{ assetId: owned, ok: true }] })
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it.each(['automatic', 'manual'] as const)('recovers an expired DB variation token through the %s entry point, leaving a fresh token blocked', async (entry) => {
    // Put the fresh row first so automatic selection must actually skip it.
    const fresh = addAsset('fresh', false)
    const expired = addAsset('expired', false)
    db.prepare("UPDATE media_assets SET variation_token='fresh-token',variation_started_at=? WHERE id=?")
      .run(new Date(Date.now() - 60_000).toISOString(), fresh)
    db.prepare("UPDATE media_assets SET variation_token='expired-token',variation_started_at=? WHERE id=?")
      .run(new Date(Date.now() - 31 * 60_000).toISOString(), expired)
    const beforeFresh = asset(fresh)
    expect(variationProgress().jobs).toEqual([])
    if (entry === 'automatic') expect(await enqueueNextAutoVariation()).toBe(asset(expired).filename)
    else {
      expect((await queueVariation(fresh)).ok).toBe(false)
      expect((await queueVariation(expired)).ok).toBe(true)
    }
    expect(asset(expired)).toMatchObject({ variation_token: null, variation_started_at: null })
    expect(asset(fresh)).toEqual(beforeFresh)
    expect(fake.ensure).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    expect(fake.ensure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: expired, variation_token: null }),
      expect.objectContaining({ force: entry === 'manual', signal: expect.any(AbortSignal) }))
    expect(asset(fresh)).toEqual(beforeFresh)
    expect(variationProgress().jobs).toEqual([])
  })
})

describe('choosing and refining the registered variant', () => {
  it('registers an earlier result, rebinding unpublished posts but leaving published history', async () => {
    const owned = addAsset('choose')
    const first = asset(owned).active_variant_id!
    const second = addVariant(owned, 'second')
    const pending = draft([owned])
    const posted = draft([owned])
    db.prepare("UPDATE posts SET status='published' WHERE id=?").run(posted)
    const history = getPostMedia(posted)
    expect(await selectVariant(owned, first)).toEqual({ ok: true, message: '이 결과를 변형본으로 등록했습니다.' })
    expect(asset(owned).active_variant_id).toBe(first)
    expect(getPostMedia(pending)[0]).toMatchObject({ variant_id: first, alt_text: null, r2_key: null })
    expect(getPost(pending)?.error).toContain('최종 사진이 바뀌었습니다')
    expect(getPostMedia(posted)).toEqual(history)
    expect(getPostMedia(posted)[0].variant_id).toBe(second)
    expect(await selectVariant(owned, first)).toEqual({ ok: true, message: '이미 등록된 변형본입니다.' })
  })

  it.each(['tampered', 'other-asset', 'stale-source', 'leased'] as const)('refuses to register a %s result', async (kind) => {
    const owned = addAsset(`refuse-${kind}`)
    const first = asset(owned).active_variant_id!
    const second = addVariant(owned, 'second')
    let target = first
    if (kind === 'tampered') fake.bytes.set(db.prepare('SELECT path FROM media_variants WHERE id=?').pluck().get(first) as string, Buffer.from('changed'))
    if (kind === 'other-asset') target = asset(addAsset('someone-else')).active_variant_id!
    if (kind === 'stale-source') db.prepare("UPDATE media_variants SET source_sha256='old' WHERE id=?").run(first)
    if (kind === 'leased') db.prepare("UPDATE media_assets SET variation_token='busy',variation_started_at=? WHERE id=?")
      .run(new Date().toISOString(), owned)
    expect((await selectVariant(owned, target)).ok).toBe(false)
    expect(asset(owned).active_variant_id).toBe(second)
  })

  it('queues one guided refinement of the registered variant and rejects a stale or duplicate request', async () => {
    const owned = addAsset('refine')
    const active = asset(owned).active_variant_id!
    const older = addVariant(owned, 'older')
    db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(active, owned)
    expect((await refineVariation(owned, active, '   ')).ok).toBe(false)
    expect((await refineVariation(owned, older, '액자만 바꿔 주세요')).ok).toBe(false)
    expect((await refineVariation(owned, active, '액자만 바꿔 주세요')).ok).toBe(true)
    expect((await refineVariation(owned, active, '한 번 더')).ok).toBe(false)
    expect((await selectVariant(owned, older)).ok).toBe(false)
    await vi.runAllTimersAsync()
    expect(fake.ensure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: owned }),
      expect.objectContaining({ force: true, refine: { baseVariantId: active, guide: '액자만 바꿔 주세요' } }))
  })
})
