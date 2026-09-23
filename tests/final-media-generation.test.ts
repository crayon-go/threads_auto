import { createHash } from 'node:crypto'
import path from 'node:path'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateNewPost, regeneratePost } from '../src/lib/services/content-generator'
import { getPost, getPostMedia } from '@/lib/services/queue'
import type { MediaAssetRow } from '@/lib/services/media-manager'
import { db, media } from './setup'

const fake = vi.hoisted(() => ({
  bytes: new Map<string, Buffer>(), vision: [] as string[], unreadable: new Set<string>(),
  onDecode: vi.fn(),
  ai: vi.fn<(...args: unknown[]) => Promise<{ point: string; text: string; topic_tag: string; alt_texts: string[] }>>(),
  reserve: vi.fn<(postId: number, count: number, kind: string) => Promise<MediaAssetRow[]>>(),
}))
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  createReadStream: (p: string) => {
    const bytes = fake.bytes.get(p)
    if (!bytes) throw new Error('Synthetic missing file')
    return Readable.from([bytes.subarray(0, 2), bytes.subarray(2)])
  },
}))
vi.mock('node:fs/promises', () => ({ default: {
  readFile: async (p: string) => {
    const bytes = fake.bytes.get(p)
    if (!bytes) throw new Error('Synthetic missing file')
    return bytes
  },
  realpath: async (p: string) => p,
  stat: async (p: string) => {
    const bytes = fake.bytes.get(p)
    if (!bytes) throw new Error('Synthetic missing file')
    return { isFile: () => true, size: bytes.length }
  },
} }))
vi.mock('sharp', () => ({ default: (p: string | Buffer) => {
  if (typeof p === 'string' && !fake.bytes.has(p)) throw new Error('Unexpected image path')
  const image = {
    metadata: async () => ({ width: 640, height: 480, format: 'jpeg' }),
    stats: async () => { fake.onDecode(); return {} },
    rotate: () => image, resize: () => image, jpeg: () => image, raw: () => image,
    toBuffer: async (options?: { resolveWithObject: boolean }) => {
      if (options?.resolveWithObject) {
        fake.onDecode()
        return { data: p, info: { width: 640, height: 480 } }
      }
      if (typeof p !== 'string') throw new Error('Unexpected vision buffer')
      if (fake.unreadable.has(p)) throw new Error('Synthetic decode failure')
      fake.vision.push(p)
      return fake.bytes.get(p)!
    },
  }
  return image
} }))
vi.mock('@/lib/clients/claude', () => ({
  ClaudeNotConfiguredError: class extends Error {},
  isClaudeConfigured: () => true, generateStructured: fake.ai,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/services/media-manager', () => ({ reserveAssets: fake.reserve, listUsableAssets: () => [] }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

const generated = { point: 'Final image point', text: 'FINAL CAPTION', topic_tag: 'test', alt_texts: ['FIRST ALT', 'SECOND ALT'], needs_review: false, review_reason: '' }
const root = path.join(process.cwd(), 'media', 'synthetic')
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function asset(id = 1, variant = true, kind = 'image') {
  const source = path.join(root, `${id}-source.${kind === 'image' ? 'jpg' : 'mp4'}`)
  const final = path.join(root, `${id}-final.jpg`)
  fake.bytes.set(source, Buffer.from(`source ${id}`))
  fake.bytes.set(final, Buffer.from(`final ${id}`))
  db.prepare(`INSERT INTO media_assets (id, filename, path, kind, screen_state)
    VALUES (?, ?, ?, ?, 'passed')`).run(id, path.basename(source), source, kind)
  if (variant && kind === 'image') {
    db.prepare(`INSERT INTO media_variants (id, asset_id, source_sha256, sha256, path)
      VALUES (?, ?, ?, ?, ?)`).run(id, id, digest(fake.bytes.get(source)!), digest(fake.bytes.get(final)!), final)
    db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(id, id)
  }
  return { source, final }
}

function draft(text = '', mediaType = 'TEXT') {
  return Number(db.prepare("INSERT INTO posts (type, text, media_type, status) VALUES ('post', ?, ?, 'draft')").run(text, mediaType).lastInsertRowid)
}

function legacyAttachment(postId: number, assetId: number, source: string, position = 0) {
  db.prepare("UPDATE media_assets SET status='reserved', used_by_post_id=? WHERE id=?").run(postId, assetId)
  db.prepare(`INSERT INTO post_media (post_id, kind, local_path, alt_text, position)
    VALUES (?, 'image', ?, 'OLD ALT', ?)`).run(postId, source, position)
}

function boundAttachment(postId: number, assetId: number, position = 0) {
  db.prepare(`UPDATE media_assets SET status='reserved', used_by_post_id=?,
    source_sha256=(SELECT source_sha256 FROM media_variants WHERE id=media_assets.active_variant_id) WHERE id=?`)
    .run(postId, assetId)
  db.prepare(`INSERT INTO post_media
    (post_id, kind, local_path, generated_path, alt_text, position, asset_id, variant_id, source_sha256, media_sha256)
    SELECT ?, a.kind, a.path, v.path, 'OLD ALT', ?, a.id, v.id, a.source_sha256, v.sha256
      FROM media_assets a JOIN media_variants v ON v.id=a.active_variant_id WHERE a.id=?`)
    .run(postId, position, assetId)
}

beforeEach(() => {
  fake.bytes.clear()
  fake.vision.length = 0
  fake.unreadable.clear()
  fake.onDecode.mockReset()
  fake.ai.mockReset().mockResolvedValue(generated)
  fake.reserve.mockReset().mockImplementation(async (postId, count, kind) => {
    const assets = db.prepare("SELECT * FROM media_assets WHERE kind=? AND status='inbox' ORDER BY id LIMIT ?")
      .all(kind, count) as MediaAssetRow[]
    assets.forEach((a) => db.prepare("UPDATE media_assets SET status='reserved', used_by_post_id=? WHERE id=?").run(postId, a.id))
    return assets
  })
})

describe('final media generation', () => {
  it('uses the exact final inputs and atomically binds ordered alt text, identities and paths', async () => {
    const first = asset(1)
    const second = asset(2)
    const result = await generateNewPost({ media: 2 })
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error(result.error)
    expect(fake.vision).toEqual([first.final, second.final])
    const options = fake.ai.mock.calls[0][3] as { images: { base64: string }[] }
    expect(options.images.map((i) => Buffer.from(i.base64, 'base64').toString())).toEqual(['final 1', 'final 2'])
    expect(getPostMedia(result.postId)).toMatchObject([
      { asset_id: 1, variant_id: 1, local_path: first.source, generated_path: first.final, alt_text: 'FIRST ALT',
        source_sha256: digest(fake.bytes.get(first.source)!), media_sha256: digest(fake.bytes.get(first.final)!) },
      { asset_id: 2, variant_id: 2, local_path: second.source, generated_path: second.final, alt_text: 'SECOND ALT' },
    ])
    expect(fake.ai).toHaveBeenCalledTimes(1)
  })

  it('queues a missing variant before AI and leaves the slot empty', async () => {
    asset(1, false)
    const id = draft()
    expect(await generateNewPost({ slotPostId: id, media: 1 })).toMatchObject({ ok: false, skipped: true, error: expect.stringContaining('변형을 준비한 뒤 본문을 다시 생성') })
    expect(media.enqueueVariation).toHaveBeenCalledWith(1)
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPost(id)).toMatchObject({ text: '', generation_token: null })
    expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'inbox' })
  })

  it('does not generate a new caption over existing slot attachments', async () => {
    const paths = asset()
    const id = draft('', 'IMAGE')
    legacyAttachment(id, 1, paths.source)
    expect(await generateNewPost({ slotPostId: id })).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPostMedia(id)[0].alt_text).toBe('OLD ALT')
  })

  it.each([1, 2, 'video'] as const)('never falls back to text for missing explicit media %s', async (plan) => {
    if (plan === 2) asset()
    expect(await generateNewPost({ media: plan })).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(db.prepare('SELECT * FROM posts').all()).toEqual([])
  })

  it.each([1, 2])('fails unreadable image %s instead of shifting alt positions', async (unreadable) => {
    asset(1)
    asset(2)
    fake.unreadable.add(path.join(root, `${unreadable}-final.jpg`))
    expect(await generateNewPost({ media: 2 })).toMatchObject({ ok: false, skipped: true,
      error: '선택한 최종 사진을 읽을 수 없습니다. 변형을 다시 준비한 뒤 본문을 생성해 주세요.' })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPostMedia(1)).toEqual([])
  })

  it.each(['source', 'final', 'active', 'owner', 'registry', 'token', 'revision'])('discards AI when %s changes mid-generation', async (change) => {
    const paths = asset()
    const id = draft()
    fake.ai.mockImplementationOnce(async () => {
      if (change === 'source') fake.bytes.set(paths.source, Buffer.from('new source'))
      if (change === 'final') fake.bytes.set(paths.final, Buffer.from('new final'))
      if (change === 'active') db.exec('UPDATE media_assets SET active_variant_id=NULL')
      if (change === 'owner') db.exec('UPDATE media_assets SET used_by_post_id=NULL')
      if (change === 'registry') db.exec("UPDATE media_variants SET sha256='changed'")
      if (change === 'token') db.exec("UPDATE posts SET generation_token='new-worker'")
      if (change === 'revision') db.exec('UPDATE posts SET content_revision=content_revision+1')
      return generated
    })
    expect(await generateNewPost({ slotPostId: id, media: 1 })).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expect(getPost(id)?.text).toBe('')
    expect(getPostMedia(id)).toEqual([])
  })

  it.each([false, true])('discards AI if source changes during the final decode (regenerate=%s)', async (regenerate) => {
    const paths = asset()
    const id = draft(regenerate ? 'OLD' : '', regenerate ? 'IMAGE' : 'TEXT')
    if (regenerate) legacyAttachment(id, 1, paths.source)
    const before = getPostMedia(id)
    fake.ai.mockImplementationOnce(async () => {
      fake.onDecode.mockImplementationOnce(() => fake.bytes.set(paths.source, Buffer.from('changed during final decode')))
      return generated
    })
    const result = regenerate ? await regeneratePost(id) : await generateNewPost({ slotPostId: id, media: 1 })
    expect(result).toMatchObject({ ok: false, skipped: true, error: expect.stringContaining('확인 중 원본이나 최종 파일이 변경') })
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expect(getPost(id)?.text).toBe(regenerate ? 'OLD' : '')
    expect(getPostMedia(id)).toEqual(before)
  })

  it('rolls back caption and attachments together on insert failure', async () => {
    asset()
    const id = draft()
    db.exec("CREATE TRIGGER fail_attachment BEFORE INSERT ON post_media BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
    expect(await generateNewPost({ slotPostId: id, media: 1 })).toMatchObject({ ok: false, error: 'synthetic failure' })
    expect(getPost(id)).toMatchObject({ text: '', generation_token: null })
    expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'inbox' })
  })

  it.each(['bound', 'legacy-local', 'legacy-generated'])('releases a failed slot reservation despite a rejected post retaining its %s reference', async (binding) => {
    const paths = asset()
    const rejected = draft('REJECTED CAPTION', 'IMAGE')
    if (binding === 'bound') boundAttachment(rejected, 1)
    else legacyAttachment(rejected, 1, paths.source)
    if (binding === 'legacy-generated') {
      db.prepare("UPDATE post_media SET local_path='/synthetic/old-source.jpg', generated_path=? WHERE post_id=?")
        .run(paths.source, rejected)
    }
    db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(rejected)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    const history = getPostMedia(rejected)
    const oldPost = getPost(rejected)
    const slot = draft()
    fake.ai.mockRejectedValueOnce(new Error('Synthetic AI failure'))
    expect(await generateNewPost({ slotPostId: slot, media: 1 })).toMatchObject({ ok: false, error: 'Synthetic AI failure' })
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'inbox', used_by_post_id: null })
    expect(getPostMedia(rejected)).toEqual(history)
    expect(getPost(rejected)).toEqual(oldPost)
    expect(getPost(slot)).toMatchObject({ text: '', generation_token: null })
  })

  it('uses original video bytes without vision or a variant', async () => {
    const paths = asset(1, false, 'video')
    const result = await generateNewPost({ media: 'video' })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(fake.vision).toEqual([])
    expect(getPostMedia(result.postId)[0]).toMatchObject({ kind: 'video', variant_id: null, generated_path: null,
      local_path: paths.source, media_sha256: digest(fake.bytes.get(paths.source)!) })
  })
})

describe('final media regeneration', () => {
  it('reacquires a rejected post attachment with its generation lease without approving the old caption', async () => {
    const paths = asset()
    const id = draft('REJECTED CAPTION', 'IMAGE')
    boundAttachment(id, 1)
    db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(id)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    const operation = regeneratePost(id)
    expect(getPost(id)).toMatchObject({ text: 'REJECTED CAPTION', status: 'rejected', generation_token: expect.any(String) })
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
    expect(await operation).toMatchObject({ ok: true })
    expect(getPost(id)).toMatchObject({ text: generated.text, status: 'pending', generation_token: null })
    expect(fake.vision).toEqual([paths.final])
    expect(getPostMedia(id)[0]).toMatchObject({ asset_id: 1, variant_id: 1, generated_path: paths.final, alt_text: 'FIRST ALT' })
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
  })

  it('repairs a released legacy attachment using its exact source path before AI', async () => {
    const paths = asset()
    const id = draft('OLD', 'IMAGE')
    legacyAttachment(id, 1, paths.source)
    db.prepare("UPDATE posts SET status='pending' WHERE id=?").run(id)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    expect(await regeneratePost(id)).toMatchObject({ ok: true })
    expect(fake.vision).toEqual([paths.final])
    expect(getPostMedia(id)[0]).toMatchObject({ asset_id: 1, variant_id: 1, generated_path: paths.final })
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
  })

  it('does not repair a changed released bound variant using a newer active variant', async () => {
    const paths = asset()
    const id = draft('OLD', 'IMAGE')
    boundAttachment(id, 1)
    db.prepare("UPDATE posts SET status='pending' WHERE id=?").run(id)
    const newer = path.join(root, 'newer.jpg')
    fake.bytes.set(newer, Buffer.from('new final'))
    db.prepare(`INSERT INTO media_variants (id, asset_id, source_sha256, sha256, path)
      VALUES (2, 1, ?, ?, ?)`).run(digest(fake.bytes.get(paths.source)!), digest(fake.bytes.get(newer)!), newer)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL, active_variant_id=2")
    fake.bytes.set(paths.final, Buffer.from('changed old variant'))
    const before = getPostMedia(id)
    expect(await regeneratePost(id)).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPost(id)).toMatchObject({ text: 'OLD', status: 'pending', generation_token: null })
    expect(getPostMedia(id)).toEqual(before)
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'inbox', used_by_post_id: null })
  })

  it.each(['foreign-owner', 'used', 'deleted', 'missing', 'wrong-id', 'basename'])('refuses %s attachments without claiming a lease or any reservation', async (reason) => {
    const paths = asset()
    const otherPaths = asset(2)
    const id = draft('OLD', 'IMAGE')
    const other = draft('OTHER')
    legacyAttachment(id, 1, paths.source)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    if (reason === 'foreign-owner') db.prepare("UPDATE media_assets SET status='reserved', used_by_post_id=? WHERE id=1").run(other)
    if (reason === 'used') db.exec("UPDATE media_assets SET status='used' WHERE id=1")
    if (reason === 'deleted') db.exec("UPDATE media_assets SET deleted_at='deleted' WHERE id=1")
    if (reason === 'missing') db.exec("UPDATE post_media SET local_path='/synthetic/missing.jpg'")
    if (reason === 'wrong-id') db.exec('UPDATE post_media SET asset_id=2')
    if (reason === 'basename') db.prepare('UPDATE post_media SET local_path=?').run(path.join(root, 'different-folder', path.basename(otherPaths.source)))
    const beforePost = getPost(id)
    const beforeAssets = db.prepare('SELECT * FROM media_assets ORDER BY id').all()
    expect(await regeneratePost(id)).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPost(id)).toEqual(beforePost)
    expect(db.prepare('SELECT * FROM media_assets ORDER BY id').all()).toEqual(beforeAssets)
  })

  it('validates all attachments before acquiring the first when the second has another owner', async () => {
    asset(1)
    asset(2)
    const id = draft('OLD', 'CAROUSEL')
    const other = draft('OTHER')
    boundAttachment(id, 1)
    boundAttachment(id, 2, 1)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL WHERE id=1")
    db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=2').run(other)
    db.prepare("UPDATE posts SET status='approved' WHERE id=?").run(id)
    const beforePost = getPost(id)
    const beforeAssets = db.prepare('SELECT * FROM media_assets ORDER BY id').all()
    expect(await regeneratePost(id)).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toEqual(beforePost)
    expect(db.prepare('SELECT * FROM media_assets ORDER BY id').all()).toEqual(beforeAssets)
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it('rolls back the lease and first acquisition if the second reservation write fails', async () => {
    asset(1)
    asset(2)
    const id = draft('OLD', 'CAROUSEL')
    boundAttachment(id, 1)
    boundAttachment(id, 2, 1)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    db.prepare("UPDATE posts SET status='approved' WHERE id=?").run(id)
    db.exec(`CREATE TRIGGER fail_second_reservation BEFORE UPDATE ON media_assets WHEN OLD.id=2 AND NEW.status='reserved'
      BEGIN SELECT RAISE(ABORT, 'Synthetic reservation failure'); END`)
    const beforePost = getPost(id)
    const beforeAssets = db.prepare('SELECT * FROM media_assets ORDER BY id').all()
    expect(await regeneratePost(id)).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toEqual(beforePost)
    expect(db.prepare('SELECT * FROM media_assets ORDER BY id').all()).toEqual(beforeAssets)
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it.each(['AI', 'commit'])('releases only newly acquired reservations after %s failure, preserving already owned assets', async (stage) => {
    asset(1)
    asset(2)
    const id = draft('OLD', 'CAROUSEL')
    boundAttachment(id, 1)
    boundAttachment(id, 2, 1)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL WHERE id=1")
    const before = getPostMedia(id)
    if (stage === 'AI') fake.ai.mockRejectedValueOnce(new Error('Synthetic AI failure'))
    else db.exec("CREATE TRIGGER fail_alt BEFORE UPDATE ON post_media BEGIN SELECT RAISE(ABORT, 'Synthetic attachment failure'); END")
    expect(await regeneratePost(id)).toMatchObject({ ok: false })
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expect(getPost(id)).toMatchObject({ text: 'OLD', generation_token: null })
    expect(getPostMedia(id)).toEqual(before)
    expect(db.prepare('SELECT id, status, used_by_post_id FROM media_assets ORDER BY id').all()).toEqual([
      { id: 1, status: 'inbox', used_by_post_id: null }, { id: 2, status: 'reserved', used_by_post_id: id },
    ])
  })

  it.each(['token', 'revision', 'uncertain', 'publishing', 'published', 'status', 'foreign-owner'])('does not release a new reservation after the %s fence changes', async (change) => {
    asset()
    const id = draft('OLD', 'IMAGE')
    const other = draft('OTHER')
    boundAttachment(id, 1)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    fake.ai.mockImplementationOnce(async () => {
      if (change === 'token') db.prepare("UPDATE posts SET generation_token='new-worker' WHERE id=?").run(id)
      if (change === 'revision') db.prepare('UPDATE posts SET content_revision=content_revision+1 WHERE id=?').run(id)
      if (change === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(id)
      if (change === 'publishing' || change === 'published') db.prepare('UPDATE posts SET status=? WHERE id=?').run(change, id)
      if (change === 'status') db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(id)
      if (change === 'foreign-owner') db.prepare('UPDATE media_assets SET used_by_post_id=?').run(other)
      throw new Error('Late AI failure')
    })
    expect(await regeneratePost(id)).toMatchObject({ ok: false })
    expect(getPost(id)?.text).toBe('OLD')
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get())
      .toEqual({ status: 'reserved', used_by_post_id: change === 'foreign-owner' ? other : id })
    if (change === 'token') expect(getPost(id)?.generation_token).toBe('new-worker')
  })

  it.each(['uncertain', 'generation-token', 'revision', 'legacy-container'])('does not acquire available attachments for a protected %s post', async (reason) => {
    asset()
    const id = draft('OLD', 'IMAGE')
    boundAttachment(id, 1)
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    if (reason === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(id)
    if (reason === 'generation-token') db.prepare("UPDATE posts SET generation_token='other-worker' WHERE id=?").run(id)
    if (reason === 'legacy-container') db.prepare("UPDATE posts SET threads_container_id='unknown' WHERE id=?").run(id)
    const before = getPost(id)
    expect(await regeneratePost(id, { expectedRevision: reason === 'revision' ? 99 : before!.content_revision })).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toEqual(before)
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'inbox', used_by_post_id: null })
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it('keeps the chosen immutable variant even if the active pointer changes', async () => {
    const paths = asset()
    const created = await generateNewPost({ media: 1 })
    if (!created.ok) throw new Error(created.error)
    db.exec('UPDATE media_assets SET active_variant_id=NULL')
    fake.vision.length = 0
    expect(await regeneratePost(created.postId)).toMatchObject({ ok: true })
    expect(fake.vision).toEqual([paths.final])
    expect(getPostMedia(created.postId)[0].variant_id).toBe(1)
  })

  it('repairs owned legacy attachments before AI and commits the final binding', async () => {
    const paths = asset()
    const id = draft('OLD', 'IMAGE')
    legacyAttachment(id, 1, paths.source)
    db.prepare("UPDATE post_media SET generated_path='/synthetic/missing-old.jpg'").run()
    expect(await regeneratePost(id)).toMatchObject({ ok: true })
    expect(fake.vision).toEqual([paths.final])
    expect(getPostMedia(id)[0]).toMatchObject({ asset_id: 1, variant_id: 1, generated_path: paths.final, alt_text: 'FIRST ALT' })
    expect(getPost(id)?.text).toBe('FINAL CAPTION')
  })

  it('does not repair a broken bound variant using the latest active image', async () => {
    const paths = asset()
    const created = await generateNewPost({ media: 1 })
    if (!created.ok) throw new Error(created.error)
    fake.ai.mockClear()
    fake.bytes.set(paths.final, Buffer.from('tampered'))
    expect(await regeneratePost(created.postId)).toMatchObject({ ok: false, skipped: true })
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it.each(['source', 'final', 'owner', 'binding'])('preserves old text and attachments after %s changes during regeneration', async (change) => {
    const paths = asset()
    const id = draft('OLD', 'IMAGE')
    legacyAttachment(id, 1, paths.source)
    fake.ai.mockImplementationOnce(async () => {
      if (change === 'source') fake.bytes.set(paths.source, Buffer.from('changed'))
      if (change === 'final') fake.bytes.set(paths.final, Buffer.from('changed'))
      if (change === 'owner') db.exec('UPDATE media_assets SET used_by_post_id=NULL')
      if (change === 'binding') db.exec("UPDATE post_media SET media_sha256='concurrent-change'")
      return generated
    })
    expect(await regeneratePost(id)).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)?.text).toBe('OLD')
    expect(getPostMedia(id)[0]).toMatchObject({ variant_id: null, alt_text: 'OLD ALT' })
  })

  it('rolls back every repaired attachment if an alt update fails', async () => {
    const first = asset(1)
    const second = asset(2)
    const id = draft('OLD', 'CAROUSEL')
    legacyAttachment(id, 1, first.source)
    legacyAttachment(id, 2, second.source, 1)
    const before = getPostMedia(id)
    db.exec("CREATE TRIGGER fail_alt BEFORE UPDATE OF alt_text ON post_media WHEN OLD.position=1 BEGIN SELECT RAISE(ABORT, 'synthetic alt failure'); END")
    expect(await regeneratePost(id)).toMatchObject({ ok: false, error: 'synthetic alt failure' })
    expect(getPost(id)?.text).toBe('OLD')
    expect(getPostMedia(id)).toEqual(before)
  })

  it.each(['reply', 'self_thread', 'published', 'publishing', 'uncertain', 'container', 'foreign-owner'])('rejects protected %s without AI', async (reason) => {
    const paths = asset()
    const id = draft('OLD', 'IMAGE')
    legacyAttachment(id, 1, paths.source)
    if (reason === 'reply' || reason === 'self_thread') db.prepare('UPDATE posts SET type=?').run(reason)
    if (reason === 'published' || reason === 'publishing') db.prepare('UPDATE posts SET status=?').run(reason)
    if (reason === 'uncertain') db.exec('UPDATE posts SET publication_uncertain=1')
    if (reason === 'container') db.exec("UPDATE posts SET threads_container_id='unknown'")
    if (reason === 'foreign-owner') db.exec('UPDATE media_assets SET used_by_post_id=NULL')
    expect(await regeneratePost(id)).toMatchObject({ ok: false })
    expect(fake.ai).not.toHaveBeenCalled()
    expect(getPost(id)?.text).toBe('OLD')
  })
})
