import { createHash } from 'node:crypto'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'
import * as manager from '../src/lib/services/media-manager'
import * as screener from '../src/lib/services/media-screener'
import { reacquirePostAssets } from '../src/lib/services/media-bindings'
import { readImageInfo } from '@/lib/media/image-prep'

const mock = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  forbidden: [] as string[],
  stat: vi.fn(),
  writeFile: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  unlink: vi.fn(),
  link: vi.fn(),
  access: vi.fn(),
  readdir: vi.fn(),
  digest: vi.fn(),
  ai: vi.fn(),
  snapshot: vi.fn(),
  variationPath: vi.fn(async () => null),
  cancel: vi.fn(() => ({ ok: true, message: 'Cancellation requested' })),
  enqueue: vi.fn(() => ({ ok: true, started: true, running: 1, queued: 0 })),
  azure: vi.fn(() => false),
}))

vi.mock('@/lib/services/media-manager', async () => import('../src/lib/services/media-manager'))
// The production aliases are intentionally blocked by the shared setup. Override only here.
vi.mock('@/lib/services/media-screener', () => ({ USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')" }))
vi.mock('@/lib/services/media-variants', () => ({
  recoverStuckVariations: vi.fn(() => 0),
  variationPath: mock.variationPath,
  ensureVariation: vi.fn(),
  MAX_VARIATION_ATTEMPTS: 2,
  applyOriginalCopy: vi.fn(async () => ({ status: 'created', path: '/synthetic/copy.jpg' })),
}))
vi.mock('@/lib/services/media-integrity', () => ({ captureAssetSnapshot: mock.snapshot }))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: mock.digest }))
vi.mock('@/lib/media/spec', async () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/screen-reason', () => import('../src/lib/media/screen-reason'))
vi.mock('@/lib/media/categories', async () => import('../src/lib/media/categories'))
vi.mock('@/lib/media/paths', () => ({
  INBOX_DIR: '/synthetic/media/inbox',
  UPLOAD_DIR: '/synthetic/media/inbox/.uploading',
  safeFilename: (name: string) => name,
  ensureMediaDirs: vi.fn(async () => {}),
  relativeToProject: (p: string) => p,
}))
vi.mock('@/lib/media/image-prep', () => ({
  checkImage: () => null,
  readImageInfo: vi.fn(async (p: string) => {
    if (!mock.files.has(p)) throw new Error('Unknown synthetic image')
    return { width: 640, height: 640, format: 'png', bytes: 100 }
  }),
}))
vi.mock('node:fs/promises', () => ({
  default: new Proxy({ stat: mock.stat, writeFile: mock.writeFile, readdir: mock.readdir,
    open: mock.open, unlink: mock.unlink, link: mock.link, access: mock.access }, {
    get(target, key) {
      if (key in target) return target[key as keyof typeof target]
      return () => {
        mock.forbidden.push(String(key))
        throw new Error(`Forbidden filesystem operation: ${String(key)}`)
      }
    },
  }),
}))
vi.mock('sharp', () => ({
  default: (p: string) => {
    if (!mock.files.has(p)) throw new Error('Unknown synthetic image')
    const image = {
      rotate: () => image,
      resize: () => image,
      jpeg: () => image,
      toBuffer: async () => Buffer.from(mock.files.get(p)!),
    }
    return image
  },
}))
vi.mock('@/lib/clients/claude', () => ({
  isClaudeConfigured: () => true,
  withRetry: (fn: () => unknown) => fn(),
  generateStructured: mock.ai,
}))
vi.mock('@/lib/clients/azure-image', () => ({ isAzureImageConfigured: mock.azure }))
vi.mock('@/lib/services/variation-queue', () => ({ cancelVariation: mock.cancel, enqueueVariation: mock.enqueue }))
vi.mock('@/lib/services/persona', () => ({ getPersona: () => ({ name: 'Synthetic', job: 'Synthetic' }) }))
vi.mock('@/lib/settings', () => ({ getSettings: () => ({ media_screen_enabled: true, media_screen_extra_rules: '', image_variation_enabled: true }) }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

function hash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function asset(id: number): manager.MediaAssetRow {
  return db.prepare('SELECT * FROM media_assets WHERE id=?').get(id) as manager.MediaAssetRow
}

function addAsset(name = 'photo.png', folder = 'inbox'): number {
  const p = `/synthetic/media/${folder}/${name}`
  const bytes = Buffer.from(`synthetic:${p}`)
  mock.files.set(p, bytes)
  return Number(db.prepare(`INSERT INTO media_assets
    (filename,path,kind,bytes,status,screen_state,source_sha256,subject,category,screen_flags,note)
    VALUES (?,?,'image',?,'inbox','passed',?,'scene','food','["human-flag"]','human note')`)
    .run(name, p, bytes.length, hash(bytes)).lastInsertRowid)
}

function addPost(status = 'approved'): number {
  return Number(db.prepare(`INSERT INTO posts(type,status,text,media_type,content_revision,
    threads_container_id,container_fingerprint,publish_checked_at) VALUES ('post',?,'original caption','IMAGE',3,'container','fingerprint','checked')`)
    .run(status).lastInsertRowid)
}

function addVariant(id: number): number {
  const a = asset(id)
  const p = `/synthetic/media/generated/asset-${id}.png`
  const bytes = Buffer.from(`variant-${id}`)
  mock.files.set(p, bytes)
  const variant = Number(db.prepare('INSERT INTO media_variants(asset_id,source_sha256,sha256,path) VALUES (?,?,?,?)')
    .run(id, a.source_sha256, hash(bytes), p).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variant, id)
  return variant
}

function attach(postId: number, assetId: number, legacy = false): void {
  const a = asset(assetId)
  const v = db.prepare('SELECT * FROM media_variants WHERE id=?').get(a.active_variant_id) as { path: string; sha256: string } | undefined
  db.prepare(`INSERT INTO post_media(post_id,asset_id,variant_id,kind,local_path,generated_path,source_sha256,media_sha256,alt_text,r2_key,r2_url)
    VALUES (?,?,?,'image',?,?,?,?, 'old alt','old-key','old-url')`)
    .run(postId, legacy ? null : assetId, a.active_variant_id, a.path, v?.path ?? null, a.source_sha256, v?.sha256 ?? a.source_sha256)
}

function post(id: number) {
  return db.prepare('SELECT * FROM posts WHERE id=?').get(id) as {
    status: string; media_type: string; content_revision: number; threads_container_id: string | null;
    container_fingerprint: string | null; publish_checked_at: string | null; text: string
  }
}

function attachments(id: number) {
  return db.prepare('SELECT * FROM post_media WHERE post_id=? ORDER BY id').all(id)
}

beforeEach(() => {
  mock.files.clear()
  mock.forbidden.length = 0
  mock.ai.mockReset().mockResolvedValue({ verdict: 'pass', flags: [], reason: 'synthetic pass', category: 'sky' })
  mock.stat.mockReset().mockImplementation(async (p: string) => {
    if (!p.startsWith('/synthetic/media/')) { mock.forbidden.push(p); throw new Error('Not synthetic') }
    const bytes = mock.files.get(p)
    if (!bytes) throw new Error('ENOENT')
    return { size: bytes.length, isFile: () => true }
  })
  mock.digest.mockReset().mockImplementation(async (p: string) => {
    if (!p.startsWith('/synthetic/media/')) { mock.forbidden.push(p); throw new Error('Not synthetic') }
    const bytes = mock.files.get(p)
    if (!bytes) throw new Error('ENOENT')
    return hash(bytes)
  })
  mock.readdir.mockReset().mockImplementation(async (dir: string) => {
    if (!['/synthetic/media/inbox', '/synthetic/media/inbox_person'].includes(dir)) {
      mock.forbidden.push(dir)
      throw new Error('Not synthetic inbox')
    }
    return [...mock.files.keys()].filter((p) => path.dirname(p) === dir).map((p) => path.basename(p))
  })
  mock.writeFile.mockReset().mockImplementation(async (p: string, bytes: Buffer, options: { flag: string }) => {
    if (!p.startsWith('/synthetic/media/') || options.flag !== 'wx') {
      mock.forbidden.push(`write:${p}`)
      throw new Error('Unsafe write')
    }
    if (mock.files.has(p)) throw new Error('EEXIST')
    mock.files.set(p, Buffer.from(bytes))
  })
  mock.close.mockReset().mockResolvedValue(undefined)
  mock.open.mockReset().mockImplementation(async (p: string, flag: string) => {
    if (path.dirname(p) !== '/synthetic/media/inbox/.uploading' || flag !== 'wx') {
      mock.forbidden.push(`open:${p}:${flag}`)
      throw new Error('Unsafe open')
    }
    if (mock.files.has(p)) throw new Error('EEXIST')
    mock.files.set(p, Buffer.alloc(0))
    return {
      writeFile: async (bytes: Buffer) => { mock.files.set(p, Buffer.from(bytes)) },
      close: mock.close,
    }
  })
  mock.unlink.mockReset().mockImplementation(async (p: string) => {
    if (path.dirname(p) !== '/synthetic/media/inbox/.uploading') {
      mock.forbidden.push(`unlink:${p}`)
      throw new Error('Unsafe unlink')
    }
    mock.files.delete(p)
  })
  // 2026-12-14: 올린 사진은 임시 사본을 inbox 로 link 해서 원래 이름으로 둔다
  mock.link.mockReset().mockImplementation(async (from: string, to: string) => {
    if (path.dirname(from) !== '/synthetic/media/inbox/.uploading' || path.dirname(to) !== '/synthetic/media/inbox') {
      mock.forbidden.push(`link:${from}:${to}`)
      throw new Error('Unsafe link')
    }
    if (mock.files.has(to)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
    mock.files.set(to, mock.files.get(from)!)
  })
  mock.access.mockReset().mockImplementation(async (p: string) => {
    if (!mock.files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  mock.snapshot.mockReset().mockImplementation(async (id: number) => {
    const a = asset(id)
    const v = db.prepare('SELECT * FROM media_variants WHERE id=?').get(a.active_variant_id) as { path: string; sha256: string } | undefined
    return { assetId: id, variantId: a.active_variant_id, sourcePath: a.path, sourceHash: a.source_sha256,
      mediaPath: v?.path ?? a.path, mediaHash: v?.sha256 ?? a.source_sha256, kind: a.kind }
  })
})

afterEach(() => {
  expect(mock.forbidden).toEqual([])
})

describe('coupang product photos (2026-12-03)', () => {
  it('keeps coupang product photos out of the photo menu, its counts and the usable pool', () => {
    const id = addAsset('coupang.jpg')
    db.prepare("UPDATE media_assets SET subject=NULL, category='coupang', status='reserved', used_by_post_id=? WHERE id=?").run(addPost(), id)
    expect(manager.listAssets().map((a) => a.id)).not.toContain(id)
    expect(manager.countAssets().reserved).toBe(0)
    expect(manager.listUsableAssets('image').map((a) => a.id)).not.toContain(id)
  })
})

describe('priority photos (2026-11-25)', () => {
  it('reserves priority photos first, the earliest marked first, and keeps the old order when none is marked', async () => {
    const [a, b, c, d] = ['a.png', 'b.png', 'c.png', 'd.png'].map((name) => addAsset(name))
    for (const id of [a, b, c, d]) addVariant(id)
    // 표시가 없으면 예전처럼 번호 순
    const first = await manager.reserveAssets(addPost(), 1, 'image')
    expect(first.map((x) => x.id)).toEqual([a])
    db.prepare("UPDATE media_assets SET status='inbox', used_by_post_id=NULL WHERE id=?").run(a)

    expect(manager.setPriority(d, true)).toMatchObject({ ok: true })
    db.prepare("UPDATE media_assets SET priority_at='2026-01-15T11:00:00Z' WHERE id=?").run(d)
    expect(manager.setPriority(c, true)).toMatchObject({ ok: true })
    db.prepare("UPDATE media_assets SET priority_at='2026-01-15T11:30:00Z' WHERE id=?").run(c)
    expect((await manager.reserveAssets(addPost(), 1, 'image')).map((x) => x.id)).toEqual([d])
    expect((await manager.reserveAssets(addPost(), 1, 'image')).map((x) => x.id)).toEqual([c])
    // 우선 사진을 다 쓰면 다시 예전 순서
    expect((await manager.reserveAssets(addPost(), 1, 'image')).map((x) => x.id)).toEqual([a])
  })

  it('puts a priority photo without a variant ahead of ordinary ready photos', () => {
    const ready = { id: 1, priority_at: null }
    const wanted = { id: 2, priority_at: '2026-01-15T11:00:00Z' }
    expect(manager.priorityFirst([ready, wanted]).map((x) => x.id)).toEqual([2, 1])
    expect(manager.priorityFirst([ready, { id: 3, priority_at: null }]).map((x) => x.id)).toEqual([1, 3])
  })

  it('toggles the mark, refuses used or deleted photos, and leaves a log', async () => {
    const id = addAsset()
    expect(manager.setPriority(id, true)).toMatchObject({ ok: true })
    expect(asset(id).priority_at).toBeTruthy()
    expect(manager.setPriority(id, true)).toMatchObject({ ok: true, message: '이미 우선 사진입니다.' })
    expect(manager.setPriority(id, false)).toMatchObject({ ok: true })
    expect(asset(id).priority_at).toBeNull()
    db.prepare("UPDATE media_assets SET status='used' WHERE id=?").run(id)
    expect(manager.setPriority(id, true)).toMatchObject({ ok: false })
    const gone = addAsset('gone.png')
    await manager.trashAsset(gone)
    expect(manager.setPriority(gone, true)).toMatchObject({ ok: false })
  })
})

describe('logical archive', () => {
  it('excludes archived inbox rows from usable, pending, categorization and reservation queries', async () => {
    const pending = addAsset('pending.png')
    const usable = addAsset('usable.png')
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(pending)
    db.prepare('UPDATE media_assets SET category=NULL WHERE id=?').run(usable)
    await manager.trashAsset(pending)
    await manager.trashAsset(usable)
    expect(manager.listUsableAssets('image')).toEqual([])
    expect(screener.countPendingScreen()).toBe(0)
    expect(screener.countScreenStates()).toEqual({ pending: 0, passed: 0, blocked: 0, skipped: 0 })
    expect(screener.countUncategorized()).toBe(0)
    expect(await manager.reserveAssets(addPost(), 2, 'image')).toEqual([])
    expect((await screener.screenPending()).remaining).toBe(0)
    expect((await manager.scanInbox()).added).toBe(0)
    expect(mock.ai).not.toHaveBeenCalled()
    expect(mock.digest).not.toHaveBeenCalled()
  })

  it('retains registered assets, variants, files and published history; hides archived rows everywhere', async () => {
    const id = addAsset()
    addVariant(id)
    const published = addPost('published')
    attach(published, id)
    const history = attachments(published)
    const originalPost = post(published)
    const originalFiles = new Map(mock.files)
    const variants = db.prepare('SELECT * FROM media_variants').all()
    expect(await manager.trashAsset(id)).toEqual({ ok: true, message: '삭제했습니다. 삭제함에서 복원하거나 완전히 지울 수 있습니다.' })
    expect(asset(id).deleted_at).not.toBeNull()
    expect(attachments(published)).toEqual(history)
    expect(post(published)).toEqual(originalPost)
    expect(mock.files).toEqual(originalFiles)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(variants)
    expect(manager.listAssets()).toEqual([])
    expect(manager.listAssets(['used'])).toEqual([])
    expect(manager.listUsableAssets()).toEqual([])
    expect(Object.values(manager.countAssets()).every((count) => count === 0)).toBe(true)
    expect(screener.countPendingScreen()).toBe(0)
    expect(Object.values(screener.countScreenStates()).every((count) => count === 0)).toBe(true)
    expect(screener.countUncategorized()).toBe(0)
    expect((await manager.scanInbox()).added).toBe(0)
    expect(mock.digest).not.toHaveBeenCalled()
    expect((await manager.recheck(id)).ok).toBe(false)
    expect((await screener.screenPending()).passed).toBe(0)
    expect(mock.ai).not.toHaveBeenCalled()
  })

  it('refuses to delete a photo already used by a published post and leaves it visible', async () => {
    const id = addAsset()
    addVariant(id)
    const published = addPost('published')
    attach(published, id)
    db.prepare("UPDATE media_assets SET status='used',used_by_post_id=? WHERE id=?").run(published, id)
    const before = asset(id)
    const history = attachments(published)
    expect(await manager.trashAsset(id)).toEqual({ ok: false, message: expect.stringContaining('사용한 이미지') })
    expect(asset(id)).toEqual(before)
    expect(attachments(published)).toEqual(history)
    expect(post(published).status).toBe('published')
  })

  it.each([0, 1, 2])('detaches only mutable posts and safely recomputes type with %i remaining attachments', async (remaining) => {
    const id = addAsset()
    const mutable = addPost()
    const published = addPost('published')
    attach(mutable, id)
    attach(published, id)
    const history = attachments(published)
    for (let i = 0; i < remaining; i++) attach(mutable, addAsset(`remaining-${i}.png`))
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(mutable, id)
    expect((await manager.trashAsset(id)).ok).toBe(true)
    expect(attachments(mutable)).toHaveLength(remaining)
    expect(attachments(published)).toEqual(history)
    expect(post(mutable)).toMatchObject({ status: 'pending', content_revision: 4,
      media_type: ['TEXT', 'IMAGE', 'CAROUSEL'][remaining], threads_container_id: null,
      container_fingerprint: null, publish_checked_at: null, text: 'original caption' })
  })

  it.each(['generation', 'publishing', 'uncertain', 'legacy-container', 'variation'])('refuses archive and recheck under %s protection', async (protection) => {
    const id = addAsset()
    addVariant(id)
    const owner = addPost(protection === 'publishing' ? 'publishing' : 'approved')
    attach(owner, id)
    if (protection === 'generation') db.prepare("UPDATE posts SET generation_token='lease' WHERE id=?").run(owner)
    if (protection === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(owner)
    if (protection === 'legacy-container') db.prepare('UPDATE posts SET container_fingerprint=NULL WHERE id=?').run(owner)
    if (protection === 'variation') db.prepare("UPDATE media_assets SET variation_token='lease' WHERE id=?").run(id)
    const before = asset(id)
    const media = attachments(owner)
    expect((await manager.trashAsset(id)).ok).toBe(false)
    expect((await manager.recheck(id)).ok).toBe(false)
    expect((await manager.deletePhotos([id]))).toEqual({ deleted: 0, kept: 1 })
    expect(manager.setSubject(id, 'person').ok).toBe(false)
    expect(asset(id)).toEqual(before)
    expect(attachments(owner)).toEqual(media)
    expect(mock.stat).not.toHaveBeenCalled()
  })

  it.each(['legacy-path', 'owner-only'])('also protects %s references, never basename matches', async (reference) => {
    const id = addAsset()
    const owner = addPost('publishing')
    if (reference === 'legacy-path') attach(owner, id, true)
    else db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(owner, id)
    expect((await manager.trashAsset(id)).ok).toBe(false)
    const unrelated = addAsset('photo.png', 'inbox_person')
    expect((await manager.trashAsset(unrelated)).ok).toBe(true)
  })

  it('refuses to delete while the variation token is still held', async () => {
    const id = addAsset()
    db.prepare("UPDATE media_assets SET variation_token='running' WHERE id=?").run(id)
    expect(await manager.trashAsset(id)).toMatchObject({ ok: false, message: expect.stringContaining('기다려') })
    expect(asset(id).deleted_at).toBeNull()
  })
})

describe('variant ownership', () => {
  it('markUsed requires asset identity and matching owner; no path or history rewriting', async () => {
    const id = addAsset()
    const duplicate = addAsset('photo.png', 'inbox_person')
    const published = addPost('published')
    const other = addPost()
    attach(published, id)
    attach(published, duplicate)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(published, id)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(other, duplicate)
    const history = attachments(published)
    const files = new Map(mock.files)
    await manager.markUsed(published)
    expect(asset(id)).toMatchObject({ status: 'used', path: '/synthetic/media/inbox/photo.png' })
    expect(asset(duplicate).status).toBe('reserved')
    expect(attachments(published)).toEqual(history)
    expect(mock.files).toEqual(files)
  })

  it.each(['rejected', 'failed'])('releases %s ownership without losing bindings so it can be reacquired', (status) => {
    const id = addAsset()
    addVariant(id)
    const owner = addPost(status)
    attach(owner, id)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(owner, id)
    const media = attachments(owner)
    manager.releaseAssets(owner)
    expect(asset(id)).toMatchObject({ status: 'inbox', used_by_post_id: null })
    expect(attachments(owner)).toEqual(media)
    expect(db.transaction(() => reacquirePostAssets(owner))()).toBeNull()
    expect(asset(id)).toMatchObject({ status: 'reserved', used_by_post_id: owner })
  })

  it('attaches captured identity and hashes, not basename-derived paths', async () => {
    const id = addAsset()
    const variant = addVariant(id)
    const owner = addPost()
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(owner, id)
    await manager.attachToPost(owner, [asset(id)], ['final alt'])
    expect(attachments(owner)[0]).toMatchObject({ asset_id: id, variant_id: variant,
      source_sha256: asset(id).source_sha256, generated_path: `/synthetic/media/generated/asset-${id}.png`, alt_text: 'final alt' })
    expect(post(owner).status).toBe('pending')
  })

  it('rolls back attachment replacement and approval invalidation if ownership changes during capture', async () => {
    const id = addAsset()
    addVariant(id)
    const owner = addPost()
    const other = addPost()
    attach(owner, id)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(owner, id)
    const previousPost = post(owner)
    const previousMedia = attachments(owner)
    const capture = mock.snapshot.getMockImplementation()!
    mock.snapshot.mockImplementationOnce(async (id: number) => {
      const snapshot = await capture(id)
      db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(other, id)
      return snapshot
    })
    await expect(manager.attachToPost(owner, [asset(id)])).rejects.toThrow()
    expect(post(owner)).toEqual(previousPost)
    expect(attachments(owner)).toEqual(previousMedia)
  })

  it('does not reserve a candidate archived during async variation lookup or after generation lease loss', async () => {
    const id = addAsset()
    const owner = addPost()
    mock.variationPath.mockImplementationOnce(async () => {
      await manager.trashAsset(id)
      return null
    })
    expect(await manager.reserveAssets(owner, 1, 'image')).toEqual([])
    const available = addAsset('available.png')
    expect(await manager.reserveAssets(owner, 1, 'image', () => false)).toEqual([])
    expect(asset(available).status).toBe('inbox')
  })
})

describe('source identity and screening CAS', () => {
  it('reserves all planned images atomically and never substitutes after an ownership change', async () => {
    const first = addAsset('planned-a.png')
    const second = addAsset('planned-b.png')
    addVariant(first); addVariant(second)
    const owner = addPost()
    const other = addPost()
    const snapshots = await Promise.all([mock.snapshot(first), mock.snapshot(second)])
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(other, second)
    expect(manager.reserveSelectedAssets(owner, snapshots)).toEqual([])
    expect(asset(first).status).toBe('inbox')
    expect(asset(second).used_by_post_id).toBe(other)
    db.prepare("UPDATE media_assets SET status='inbox',used_by_post_id=NULL WHERE id=?").run(second)
    expect(manager.reserveSelectedAssets(owner, snapshots).map(row => row.id)).toEqual([first, second])
  })
  it('reports an unreadable inbox folder, and no longer reads the person folder (2026-12-13)', async () => {
    mock.readdir.mockRejectedValueOnce(new Error('Synthetic directory access failure'))
    mock.files.set('/synthetic/media/inbox_person/ready.png', Buffer.from('synthetic ready image'))
    expect(await manager.scanInbox()).toMatchObject({ added: 0, errors: [expect.stringContaining('폴더를 읽지 못했습니다')] })
    expect(await manager.scanInbox()).toMatchObject({ added: 0 })
    expect(manager.listAssets()).toEqual([])
    expect(mock.readdir.mock.calls.map(([dir]) => dir)).toEqual(['/synthetic/media/inbox', '/synthetic/media/inbox'])
  })

  it('reports unreadable new files instead of silently treating the folder as unchanged', async () => {
    mock.files.set('/synthetic/media/inbox/unreadable.png', Buffer.from('synthetic image'))
    mock.digest.mockRejectedValueOnce(new Error('Synthetic read failure'))
    expect(await manager.scanInbox()).toMatchObject({ added: 0, errors: [expect.stringContaining('unreadable.png')] })
    expect(manager.listAssets()).toEqual([])
  })

  it('defers a busy inbox image without registering a rejected row and allows a later scan', async () => {
    const busyPath = '/synthetic/media/inbox/busy.png'
    mock.files.set(busyPath, Buffer.from('synthetic busy image'))
    mock.files.set('/synthetic/media/inbox/ready.png', Buffer.from('synthetic ready image'))
    const files = new Map(mock.files)
    vi.mocked(readImageInfo).mockRejectedValueOnce(Object.assign(new Error('Synthetic image decoder busy'), { code: 'IMAGE_PREP_BUSY' }))

    expect(await manager.scanInbox()).toEqual({ added: 1, missing: 0, skipped: ['busy.png'], rejected: [] })
    expect(db.prepare('SELECT * FROM media_assets WHERE path=?').get(busyPath)).toBeUndefined()
    expect(manager.listAssets()).toMatchObject([{ filename: 'ready.png', status: 'inbox', note: null }])
    expect(mock.files).toEqual(files)

    // 진행 — 새 파일만 세고(이미 등록된 ready.png 는 빼고), 다음에 등록된 파일을 하나씩 확인한다
    const steps: { phase: string; done: number; total: number; current: string | null }[] = []
    expect(await manager.scanInbox((step) => steps.push({ phase: step.phase, done: step.done, total: step.total, current: step.current })))
      .toEqual({ added: 1, missing: 0, skipped: [], rejected: [] })
    expect(steps).toEqual([
      { phase: 'new', done: 0, total: 1, current: 'busy.png' },
      { phase: 'check', done: 0, total: 2, current: expect.any(String) },
      { phase: 'check', done: 1, total: 2, current: expect.any(String) },
    ])
    expect(db.prepare('SELECT * FROM media_assets WHERE path=?').get(busyPath)).toMatchObject({ status: 'inbox', note: null })
    expect(mock.files).toEqual(files)
  })

  it('returns retry-later on busy recheck without changing the asset, reservation, variant or approval', async () => {
    const id = addAsset()
    addVariant(id)
    const owner = addPost()
    attach(owner, id)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=?,screened_at='checked',variation_attempts=1 WHERE id=?").run(owner, id)
    const before = asset(id)
    const approved = post(owner)
    const media = attachments(owner)
    const variants = db.prepare('SELECT * FROM media_variants').all()
    mock.files.set(before.path, Buffer.from('replacement not yet inspected'))
    const files = new Map(mock.files)
    const changes = db.prepare('SELECT total_changes() AS count').get()
    vi.mocked(readImageInfo).mockRejectedValueOnce(Object.assign(new Error('Synthetic image decoder busy'), { code: 'IMAGE_PREP_BUSY' }))

    expect(await manager.recheck(id)).toEqual({ ok: false, message: '이미지 처리 중입니다. 잠시 후 다시 검사해 주세요.' })
    expect(db.prepare('SELECT total_changes() AS count').get()).toEqual(changes)
    expect(asset(id)).toEqual(before)
    expect(post(owner)).toEqual(approved)
    expect(attachments(owner)).toEqual(media)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(variants)
    expect(mock.files).toEqual(files)
  })

  it('registers a browser-keyed saved image as a new private source, not an existing asset or variant', async () => {
    const original = addAsset('downloaded.png')
    addVariant(original)
    const published = addPost('published')
    attach(published, original)
    db.prepare("UPDATE media_assets SET status='used',used_by_post_id=? WHERE id=?").run(published, original)
    const before = asset(original)
    const history = attachments(published)
    const registry = db.prepare('SELECT * FROM media_variants').all()
    const bytes = mock.files.get(`/synthetic/media/generated/asset-${original}.png`)!
    const importKey = '11111111-1111-4111-8111-111111111111'
    const uploaded = await manager.saveUpload('downloaded.png', bytes, 'scene', { importKey })
    expect(uploaded.ok).toBe(true)
    if (!uploaded.ok) throw new Error(uploaded.error)
    expect(uploaded.asset.id).not.toBe(original)
    // 같은 이름의 원본이 inbox 에 있으니 덮어쓰지 않고 -2 를 붙인다
    expect(uploaded.asset.path).toBe('/synthetic/media/inbox/downloaded-2.png')
    expect(mock.files.get(before.path)).toEqual(Buffer.from(`synthetic:${before.path}`))
    expect(uploaded.asset).toMatchObject({ filename: 'downloaded.png', import_key: importKey,
      source_sha256: hash(bytes), status: 'inbox', screen_state: 'skipped', active_variant_id: null,
      used_by_post_id: null, used_at: null, deleted_at: null })
    expect(mock.files.get(uploaded.asset.path)).toEqual(bytes)
    expect(await manager.saveUpload('downloaded.png', bytes, 'scene', { importKey }))
      .toEqual({ ok: true, asset: uploaded.asset, reused: true })
    expect(mock.open).toHaveBeenCalledTimes(1)
    expect(asset(original)).toEqual(before)
    expect(attachments(published)).toEqual(history)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(registry)
  })

  it('concurrent same-name uploads stage in exclusive UUID files and land in inbox without overwriting each other', async () => {
    const results = await Promise.all([manager.saveUpload('same.png', Buffer.from('first')),
      manager.saveUpload('same.png', Buffer.from('second'))])
    expect(results.every((r) => r.ok)).toBe(true)
    const rows = manager.listAssets()
    expect(new Set(rows.map((a) => a.path)).size).toBe(2)
    expect(rows.map((a) => a.path).sort()).toEqual(['/synthetic/media/inbox/same-2.png', '/synthetic/media/inbox/same.png'])
    for (const a of rows) {
      expect(a.filename).toBe('same.png')
      expect(a.source_sha256).toBe(hash(mock.files.get(a.path)!))
    }
    expect(mock.open.mock.calls.every(([p]) => /\/inbox\/\.uploading\/[0-9a-f-]{36}\.png$/.test(p))).toBe(true)
    // 임시 사본은 남지 않는다
    expect([...mock.files.keys()].filter((p) => p.includes('.uploading'))).toEqual([])
    expect(mock.open).toHaveBeenCalledTimes(2)
    expect(mock.open.mock.calls.every(([, flag]) => flag === 'wx')).toBe(true)
    expect(mock.close).toHaveBeenCalledTimes(2)
    expect(mock.writeFile).not.toHaveBeenCalled()
  })

  it('keeps private uploads outside scanner discovery even while validation is in flight', async () => {
    const open = mock.open.getMockImplementation()!
    mock.open.mockImplementationOnce(async (p: string, flag: string) => {
      const handle = await open(p, flag)
      return { ...handle, writeFile: async (bytes: Buffer) => {
        await handle.writeFile(bytes)
        expect((await manager.scanInbox()).added).toBe(0)
        expect(manager.listAssets()).toEqual([])
      } }
    })
    const uploaded = await manager.saveUpload('display.png', Buffer.from('private upload'))
    expect(uploaded.ok).toBe(true)
    expect(manager.listAssets()).toHaveLength(1)
    // 올린 사진은 모두 인물 없는 사진이고 검사를 거치지 않는다 (2026-12-13)
    expect(manager.listAssets()[0]).toMatchObject({ filename: 'display.png', subject: 'scene', screen_state: 'skipped' })
    expect(mock.readdir.mock.calls.map(([dir]) => dir)).toEqual(['/synthetic/media/inbox'])
  })

  it('does not adopt, overwrite or delete a human record on a forced DB path collision', async () => {
    const open = mock.open.getMockImplementation()!
    let human!: manager.MediaAssetRow
    let originalFiles!: Map<string, Buffer>
    mock.open.mockImplementationOnce(async (p: string, flag: string) => {
      const handle = await open(p, flag)
      return { ...handle, writeFile: async (bytes: Buffer) => {
        await handle.writeFile(bytes)
        const inserted = db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,source_sha256,subject,screen_state,note)
          VALUES ('human-name.png',?,'image',?,?,'person','blocked','human decision')`).run(p, bytes.length, hash(bytes))
        human = asset(Number(inserted.lastInsertRowid))
        originalFiles = new Map(mock.files)
      } }
    })
    // 올린 사진은 inbox 에 따로 등록되고, 임시 경로를 가리키는 사람의 기록과 파일은 그대로 둔다
    const uploaded = await manager.saveUpload('display.png', Buffer.from('human changed it'), 'scene')
    expect(uploaded.ok).toBe(true)
    if (!uploaded.ok) return
    expect(uploaded.asset.path).toBe('/synthetic/media/inbox/display.png')
    expect(asset(human.id)).toEqual(human)
    expect(mock.files.get(human.path)).toEqual(originalFiles.get(human.path))
    expect(mock.unlink).not.toHaveBeenCalled()
  })

  it('never overwrites or unlinks an existing file on an exclusive-open collision', async () => {
    const open = mock.open.getMockImplementation()!
    let collisionPath!: string
    mock.open.mockImplementationOnce(async (p: string, flag: string) => {
      collisionPath = p
      mock.files.set(p, Buffer.from('existing file'))
      return open(p, flag)
    })
    expect(await manager.saveUpload('display.png', Buffer.from('new bytes'))).toMatchObject({ ok: false, error: expect.stringContaining('EEXIST') })
    expect(mock.files.get(collisionPath)).toEqual(Buffer.from('existing file'))
    expect(manager.listAssets()).toEqual([])
    expect(mock.unlink).not.toHaveBeenCalled()
    const retry = await manager.saveUpload('display.png', Buffer.from('new bytes'))
    expect(retry.ok).toBe(true)
    if (!retry.ok) throw new Error(retry.error)
    expect(retry.asset.path).not.toBe(collisionPath)
    expect(mock.files.get(collisionPath)).toEqual(Buffer.from('existing file'))
    expect(mock.files.get(retry.asset.path)).toEqual(Buffer.from('new bytes'))
  })

  it.each(['scan', 'recheck'])('%s detects replacement bytes, invalidates approval, preserves ownership and human metadata', async (operation) => {
    const id = addAsset()
    addVariant(id)
    const owner = addPost()
    attach(owner, id)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(owner, id)
    const before = asset(id)
    const media = attachments(owner)
    mock.files.set(before.path, Buffer.from('replacement source'))
    if (operation === 'scan') await manager.scanInbox()
    else expect((await manager.recheck(id)).ok).toBe(true)
    expect(asset(id)).toMatchObject({ status: 'reserved', used_by_post_id: owner,
      active_variant_id: null, screen_state: 'pending', screened_at: null,
      category: before.category, subject: before.subject, screen_flags: before.screen_flags, note: before.note,
      source_sha256: hash(mock.files.get(before.path)!) })
    expect(post(owner)).toMatchObject({ status: 'pending', content_revision: 4, threads_container_id: null })
    expect(attachments(owner)).toEqual(media)
  })

  it('does not adopt an unproven variant when initializing a legacy null source hash', async () => {
    const id = addAsset()
    addVariant(id)
    db.prepare('UPDATE media_assets SET source_sha256=NULL WHERE id=?').run(id)
    await manager.recheck(id)
    expect(asset(id)).toMatchObject({ active_variant_id: null, screen_state: 'pending' })
    expect(asset(id).source_sha256).not.toBeNull()
    expect(db.prepare('SELECT COUNT(*) AS c FROM media_variants').get()).toEqual({ c: 1 })
  })

  it('rechecks protection after async filesystem work', async () => {
    const id = addAsset()
    const owner = addPost()
    attach(owner, id)
    const before = asset(id)
    mock.stat.mockImplementationOnce(async () => {
      db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(owner)
      return { size: 10, isFile: () => true }
    })
    expect((await manager.recheck(id)).ok).toBe(false)
    expect(asset(id)).toEqual(before)
  })

  it('blocks mutable attachments with revision invalidation but does not rewrite published history or move files', async () => {
    const id = addAsset()
    const owner = addPost()
    const published = addPost('published')
    attach(owner, id)
    attach(published, id)
    const history = attachments(published)
    const files = new Map(mock.files)
    expect((await screener.blockAsset(id, 'human block')).ok).toBe(true)
    expect(asset(id)).toMatchObject({ screen_state: 'blocked', path: '/synthetic/media/inbox/photo.png', category: 'food' })
    expect(post(owner)).toMatchObject({ status: 'pending', content_revision: 4 })
    expect(attachments(published)).toEqual(history)
    expect(mock.files).toEqual(files)
  })

  it('records how many people a person photo shows, and never for scene photos (2026-11-18)', async () => {
    const person = addAsset('person.png', 'inbox_person')
    const scene = addAsset('scene.png')
    db.prepare("UPDATE media_assets SET screen_state='pending', subject='person', category='person_etc' WHERE id=?").run(person)
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(scene)
    mock.ai.mockResolvedValueOnce({ verdict: 'pass', flags: [], reason: '두 사람', category: 'person_etc', people: 'multi', has_text: 'overlay' })
    await screener.screenAsset(asset(person))
    mock.ai.mockResolvedValueOnce({ verdict: 'pass', flags: [], reason: '음식', category: 'food_korean', people: 'one' })
    await screener.screenAsset(asset(scene))
    expect(asset(person)).toMatchObject({ people: 'multi', has_text: 'overlay' })
    expect(asset(scene)).toMatchObject({ people: null, has_text: null })
    const [, , , options] = mock.ai.mock.calls.at(-1) as [string, unknown, unknown, { system: string }]
    expect(options.system).toContain('나오는 사람 수(people)')
  })

  it('judges the variant that will actually be posted and blocks an AI-looking one', async () => {
    const id = addAsset()
    addVariant(id)
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(id)
    mock.ai.mockResolvedValueOnce({ verdict: 'block', flags: ['ai_look'], reason: '간판 글자가 뭉개져 있다', category: 'city' })
    const result = await screener.screenAsset(asset(id))
    const [prompt, , , options] = mock.ai.mock.calls.at(-1) as [string, unknown, unknown, { images: unknown[]; system: string; cacheSystem: boolean }]
    // 원본과 올라갈 변형본 두 장을 보내고, 판정은 변형본 기준이다
    expect(options.images).toHaveLength(2)
    expect(prompt).toContain('둘째가 실제로 올라갈 사진')
    // 매번 같은 지침은 캐시하는 system 에, 이번 사진의 사정만 prompt 에 둔다
    expect(options.system).toContain('flag: ai_look')
    expect(options.cacheSystem).toBe(true)
    expect(prompt).not.toContain('flag: ai_look')
    expect(result).toMatchObject({ state: 'blocked', flags: ['ai_look'] })
    expect(screener.screenFlagLabels(asset(id).screen_flags)).toEqual(['AI 생성·합성 티가 남'])
  })

  it('sends the same cached rules for every photo so the prefix can be reused', async () => {
    const a = addAsset('a.png')
    const b = addAsset('b.png', 'inbox_person')
    addVariant(b)
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id IN (?,?)").run(a, b)
    mock.ai.mockResolvedValue({ verdict: 'pass', flags: [], reason: '', category: 'food' })
    await screener.screenAsset(asset(a))
    await screener.screenAsset(asset(b))
    const systems = mock.ai.mock.calls.slice(-2).map((c) => (c[3] as { system: string }).system)
    expect(systems[0]).toBe(systems[1])
    mock.ai.mockReset()
  })

  it('moves a photo from a pre-split category into its subcategory and records where it was taken, without overwriting finer ones', async () => {
    const legacy = addAsset('legacy.png')
    const fine = addAsset('fine.png')
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id IN (?,?)").run(legacy, fine)
    db.prepare("UPDATE media_assets SET category='cafe' WHERE id=?").run(fine)
    mock.ai.mockResolvedValue({ verdict: 'pass', flags: [], reason: '', category: 'food_japanese', region: 'japan' })
    await screener.screenAsset(asset(legacy))
    await screener.screenAsset(asset(fine))
    expect(asset(legacy)).toMatchObject({ category: 'food_japanese', region: 'japan' })
    expect(asset(fine)).toMatchObject({ category: 'cafe', region: 'japan' })
    mock.ai.mockReset()
  })

  it('gives person photos a person category even when a scene key was left on them, and keeps a set one', async () => {
    const leftover = addAsset('person1.png', 'inbox_person')
    const set = addAsset('person2.png', 'inbox_person')
    db.prepare("UPDATE media_assets SET subject='person', screen_state='pending', category='fashion' WHERE id=?").run(leftover)
    db.prepare("UPDATE media_assets SET subject='person', screen_state='pending', category='person_etc' WHERE id=?").run(set)
    mock.ai.mockResolvedValue({ verdict: 'pass', flags: [], reason: '', category: 'selfie', region: 'unknown' })
    await screener.screenAsset(asset(leftover))
    await screener.screenAsset(asset(set))
    const [prompt] = mock.ai.mock.calls.at(-1) as [string]
    expect(prompt).toContain('인물 사진이다')
    expect(asset(leftover).category).toBe('selfie')
    expect(asset(set).category).toBe('person_etc')
    // 인물 사진에 풍경용 키가 오면 기타로 둔다
    db.prepare("UPDATE media_assets SET screen_state='pending', category=NULL WHERE id=?").run(leftover)
    mock.ai.mockResolvedValue({ verdict: 'pass', flags: [], reason: '', category: 'fashion', region: 'unknown' })
    await screener.screenAsset(asset(leftover))
    expect(asset(leftover).category).toBe('person_etc')
    mock.ai.mockReset()
  })

  it('does not judge AI look on a person original', async () => {
    const id = addAsset('person.png', 'inbox_person')
    db.prepare("UPDATE media_assets SET subject='person', screen_state='pending' WHERE id=?").run(id)
    mock.ai.mockResolvedValueOnce({ verdict: 'block', flags: ['ai_look'], reason: '명찰 글자가 뭉개져 있다', category: 'etc' })
    const result = await screener.screenAsset(asset(id))
    const [prompt] = mock.ai.mock.calls.at(-1) as [string]
    expect(prompt).toContain('2번(AI 티)은 보지 않는다')
    expect(result).toMatchObject({ state: 'passed', flags: [] })
    expect(asset(id)).toMatchObject({ screen_state: 'passed', ai_look_state: null })
    // 이름은 원본에서도 그대로 본다
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(id)
    mock.ai.mockResolvedValueOnce({ verdict: 'block', flags: ['ai_look', 'name'], reason: '명찰에 다른 이름', category: 'etc' })
    expect(await screener.screenAsset(asset(id))).toMatchObject({ state: 'blocked', flags: ['name'] })
  })

  describe('Bedrock overload', () => {
    const overload = Object.assign(new Error('503 Bedrock is unable to process your request.'), { status: 503 })
    const pendingAssets = (n: number) => Array.from({ length: n }, (_, i) => {
      const id = addAsset(`p${i}.png`)
      db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(id)
      return id
    })
    afterEach(() => mock.ai.mockReset())

    it('stops picking photos after a few overload errors in a row instead of sending the whole batch', async () => {
      pendingAssets(20)
      mock.ai.mockRejectedValue(overload)
      const r = await screener.screenPending(200)
      expect(r.overloaded).toBe(true)
      // 동시 요청 3개라 차단기가 걸린 뒤 이미 보낸 몇 장만 더 받는다
      expect(mock.ai.mock.calls.length).toBeLessThanOrEqual(5)
      expect(r.failedIds).toEqual([])
      expect(r.remaining).toBe(20)
    })

    it('remembers non-overload failures so a bulk run does not retry the same photo every batch', async () => {
      const [bad, good] = pendingAssets(2)
      mock.ai.mockImplementation(async (_p: string, _s: unknown, _z: unknown, opts: { images: { base64: string }[] }) => {
        if (Buffer.from(opts.images[0].base64, 'base64').toString().includes('p0.png')) throw new Error('broken output')
        return { verdict: 'pass', flags: [], reason: '', category: 'food' }
      })
      const r = await screener.screenPending(30)
      expect(r).toMatchObject({ passed: 1, failed: 1, failedIds: [bad], remaining: 0, overloaded: false })
      expect(asset(good).screen_state).toBe('passed')
      const again = await screener.screenPending(30, { skip: new Set(r.failedIds) })
      expect(again).toMatchObject({ passed: 0, failed: 0, remaining: 0 })
    })
  })

  describe('AI look', () => {
    const aiLook = { verdict: 'block', flags: ['ai_look'], reason: '스티커 글자가 뭉개져 있다', category: 'transport' }
    const screened = (id: number) => {
      db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(id)
      return screener.screenAsset(asset(id))
    }
    beforeEach(() => { mock.azure.mockReturnValue(true); mock.enqueue.mockClear() })
    afterEach(() => mock.azure.mockReturnValue(false))

    it('labels the photo and remakes it once from the original, naming what looked fake', async () => {
      const id = addAsset()
      addVariant(id)
      mock.ai.mockResolvedValueOnce(aiLook)
      expect(await screened(id)).toMatchObject({ state: 'blocked' })
      expect(asset(id)).toMatchObject({ screen_state: 'blocked', ai_look_state: 'retrying', ai_look_reason: '스티커 글자가 뭉개져 있다' })
      // 사유에는 부연 설명 없이 핵심만 (2026-11-23) — 다시 만드는 중이라는 건 ai_look_state 표시가 맡는다
      expect(asset(id).screen_reason).toBe('AI 티: 스티커 글자가 뭉개져 있다')
      expect(mock.enqueue).toHaveBeenCalledWith(id, { force: true, fix: { aiLook: '스티커 글자가 뭉개져 있다' } })
    })

    it('isolates text-only garbling at once instead of paying for a remake that rarely fixes it (2026-11-17)', async () => {
      const id = addAsset()
      addVariant(id)
      mock.ai.mockResolvedValueOnce({ ...aiLook, text_only: true })
      expect(await screened(id)).toMatchObject({ state: 'blocked' })
      expect(asset(id)).toMatchObject({ screen_state: 'blocked', ai_look_state: 'failed', ai_look_reason: '스티커 글자가 뭉개져 있다' })
      expect(asset(id).screen_reason).toBe('AI 티(글자): 스티커 글자가 뭉개져 있다')
      expect(mock.enqueue).not.toHaveBeenCalled()
    })

    it('isolates it when the remade photo still looks fake, without trying again', async () => {
      const id = addAsset()
      addVariant(id)
      db.prepare("UPDATE media_assets SET ai_look_state='retrying', ai_look_reason='처음 본 것', ai_look_retried_at='2026-01-15T00:00:00Z' WHERE id=?").run(id)
      mock.ai.mockResolvedValueOnce(aiLook)
      await screened(id)
      expect(asset(id)).toMatchObject({ screen_state: 'blocked', ai_look_state: 'failed', ai_look_reason: '처음 본 것' })
      expect(asset(id).screen_reason).toBe('AI 티: 스티커 글자가 뭉개져 있다')
      expect(mock.enqueue).not.toHaveBeenCalled()
    })

    it('keeps a short quarantine history when a person releases the photo (2026-11-23)', async () => {
      const id = addAsset()
      addVariant(id)
      mock.ai.mockResolvedValueOnce({ ...aiLook, text_only: true })
      await screened(id)
      expect(await screener.approveBlocked(id)).toMatchObject({ ok: true })
      expect(asset(id)).toMatchObject({ screen_state: 'passed', screen_reason: '사람이 직접 통과시켰습니다.',
        released_reason: 'AI 티(글자): 스티커 글자가 뭉개져 있다' })
    })

    it('shortens old padded reasons to the core reason', () => {
      expect(screener.shortScreenReason('AI 티(글자) — 다시 만들어도 글자는 대부분 다시 뭉개져 바로 격리했습니다: 명찰 글자가 뭉개짐'))
        .toBe('AI 티(글자): 명찰 글자가 뭉개짐')
      expect(screener.shortScreenReason('AI 티 — 원본에서 다시 만들어도 남아 격리했습니다: 손가락이 여섯 개')).toBe('AI 티: 손가락이 여섯 개')
      expect(screener.shortScreenReason('AI 티 — 원본에서 한 번 다시 만드는 중: 손가락')).toBe('AI 티: 손가락')
      expect(screener.shortScreenReason('AI 티 — 다시 만들 수 없어 격리했습니다 (대기열이 가득 찼습니다): 손가락')).toBe('AI 티: 손가락')
      expect(screener.shortScreenReason('AI 티 — 원본에서 다시 만들지 못해 격리했습니다: 손가락')).toBe('AI 티: 손가락')
      expect(screener.shortScreenReason("가슴 명찰에 '최수현'이 아닌 이름")).toBe("가슴 명찰에 '최수현'이 아닌 이름")
      expect(screener.shortScreenReason(null)).toBeNull()
    })

    it('keeps a "fixed" label when the remade photo passes', async () => {
      const id = addAsset()
      addVariant(id)
      db.prepare("UPDATE media_assets SET ai_look_state='retrying', ai_look_reason='처음 본 것', ai_look_retried_at='2026-01-15T00:00:00Z' WHERE id=?").run(id)
      mock.ai.mockResolvedValueOnce({ verdict: 'pass', flags: [], reason: '자연스럽다', category: 'transport' })
      await screened(id)
      expect(asset(id)).toMatchObject({ screen_state: 'passed', ai_look_state: 'fixed' })
    })
  })

  it.each(['human', 'source', 'archive', 'publishing'])('rejects a late AI verdict after %s changes', async (change) => {
    const id = addAsset()
    const owner = addPost()
    attach(owner, id)
    let resolve!: (value: unknown) => void
    let started!: () => void
    const called = new Promise<void>((r) => { started = r })
    mock.ai.mockImplementationOnce(() => {
      started()
      return new Promise((r) => { resolve = r })
    })
    const screening = screener.screenAsset(asset(id))
    const rejected = expect(screening).rejects.toThrow()
    await called
    if (change === 'human') expect((await screener.blockAsset(id, 'human wins')).ok).toBe(true)
    if (change === 'source') mock.files.set(asset(id).path, Buffer.from('changed during AI'))
    if (change === 'archive') expect((await manager.trashAsset(id)).ok).toBe(true)
    if (change === 'publishing') db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(owner)
    resolve({ verdict: 'pass', flags: [], reason: 'late AI', category: 'sky' })
    await rejected
    if (change === 'human') expect(asset(id)).toMatchObject({ screen_state: 'blocked', screen_reason: 'human wins' })
    if (change === 'source') expect(asset(id)).toMatchObject({ screen_state: 'pending', active_variant_id: null })
    if (change === 'archive') expect(asset(id).deleted_at).not.toBeNull()
    expect(asset(id).screen_reason).not.toBe('late AI')
    expect(asset(id).category).toBe('food')
  })
})

describe('set aside', () => {
  it('keeps a set-aside photo out of posting, screening and categorization until it is returned', async () => {
    const pending = addAsset('pending.png')
    const usable = addAsset('usable.png')
    db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(pending)
    db.prepare('UPDATE media_assets SET category=NULL WHERE id=?').run(usable)
    expect(manager.setAside(pending, false).ok).toBe(true)
    expect(manager.setAside(usable, false)).toEqual({ ok: true, message: '보관했습니다. 글에는 쓰이지 않습니다.' })
    expect(asset(usable)).toMatchObject({ status: 'inbox', used_by_post_id: null, deleted_at: null })
    expect(manager.setAside(usable, false)).toEqual({ ok: true, message: '이미 보관한 사진입니다.' })
    expect(manager.listUsableAssets('image')).toEqual([])
    expect(screener.countPendingScreen()).toBe(0)
    expect(screener.countScreenStates()).toEqual({ pending: 0, passed: 0, blocked: 0, skipped: 0 })
    expect(screener.countUncategorized()).toBe(0)
    expect(await manager.reserveAssets(addPost(), 2, 'image')).toEqual([])
    expect((await screener.screenPending()).remaining).toBe(0)
    expect(mock.ai).not.toHaveBeenCalled()

    expect(manager.unsetAside(usable)).toEqual({ ok: true, message: '라이브러리로 되돌렸습니다. 다시 글에 쓰일 수 있습니다.' })
    expect(manager.unsetAside(usable)).toEqual({ ok: true, message: '이미 라이브러리에 있는 사진입니다.' })
    expect(manager.listUsableAssets('image').map((a) => a.id)).toEqual([usable])
    expect(screener.countUncategorized()).toBe(1)
  })

  it('moves a set-aside photo to the deleted list while keeping its set-aside mark', async () => {
    const id = addAsset()
    expect(manager.setAside(id, false).ok).toBe(true)
    const mark = asset(id).set_aside_at
    expect((await manager.trashAsset(id)).ok).toBe(true)
    expect(asset(id)).toMatchObject({ set_aside_at: mark, status: 'inbox' })
    expect(asset(id).deleted_at).not.toBeNull()
    expect(manager.unsetAside(id).ok).toBe(false)
    expect(manager.setAside(id, false).ok).toBe(false)
  })

  it('refuses photos assigned to a post, already used, or still being varied', () => {
    const reserved = addAsset('reserved.png')
    const owner = addPost()
    attach(owner, reserved)
    db.prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(owner, reserved)
    expect(manager.setAside(reserved, false)).toEqual({ ok: false, message: expect.stringContaining(`게시물 #${owner}`) })
    const used = addAsset('used.png')
    db.prepare("UPDATE media_assets SET status='used' WHERE id=?").run(used)
    expect(manager.setAside(used, false).ok).toBe(false)
    const queued = addAsset('queued.png')
    expect(manager.setAside(queued, true).ok).toBe(false)
    for (const id of [reserved, used, queued]) expect(asset(id).set_aside_at).toBeNull()
  })
})

describe('bulk screening progress', () => {
  it('counts how many of the waiting photos it has seen, and stops picking new ones when cancelled', async () => {
    vi.useRealTimers()
    const ids = Array.from({ length: 6 }, (_, i) => addAsset(`bulk-${i}.png`))
    for (const id of ids) db.prepare("UPDATE media_assets SET screen_state='pending' WHERE id=?").run(id)
    const release: (() => void)[] = []
    mock.ai.mockImplementation(() => new Promise((done) => {
      release.push(() => done({ verdict: 'pass', flags: [], reason: 'synthetic pass', category: 'sky' }))
    }))
    expect(screener.startBulkScreen()).toEqual({ started: true, pending: 6 })
    expect(screener.startBulkScreen()).toMatchObject({ started: false })
    await vi.waitFor(() => expect(release.length).toBeGreaterThan(0))
    expect(screener.bulkScreenProgress()).toMatchObject({ running: true, total: 6, done: 0 })
    const first = release.length
    release.splice(0).forEach((go) => go())
    await vi.waitFor(() => expect(screener.bulkScreenProgress().done).toBe(first))
    expect(screener.cancelBulkScreen()).toBe(true)
    expect(screener.bulkScreenProgress()).toMatchObject({ running: true, cancelling: true })
    // 이미 보낸 것만 마저 받고 멈춘다
    await vi.waitFor(() => expect(release.length).toBeGreaterThan(0))
    const inFlight = release.length
    release.splice(0).forEach((go) => go())
    await vi.waitFor(() => expect(screener.bulkScreenProgress().running).toBe(false))
    expect(screener.bulkScreenProgress()).toMatchObject({ total: 6, done: first + inFlight, cancelling: true })
    expect(screener.countPendingScreen()).toBe(6 - first - inFlight)
    expect(screener.cancelBulkScreen()).toBe(false)
  })
})
