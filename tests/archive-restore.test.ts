import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, db, media } from './setup'
import { deletePhotos, purgeArchivedAssets, purgeBlockedAssets, restoreAsset, trashAsset, trashAssets, listAssets, listUsableAssets, type MediaAssetRow } from '../src/lib/services/media-manager'

const mock = vi.hoisted(() => ({
  files: new Map<string, Buffer>(), forbidden: [] as string[],
  stat: vi.fn(), realpath: vi.fn(), lstat: vi.fn(), unlink: vi.fn(), digest: vi.fn(), image: vi.fn(),
  recover: vi.fn(),
}))
vi.mock('@/lib/services/media-manager', async () => import('../src/lib/services/media-manager'))
vi.mock('@/lib/services/media-variants', () => ({
  recoverStuckVariations: mock.recover, variationPath: vi.fn(), ensureVariation: vi.fn(), MAX_VARIATION_ATTEMPTS: 2,
}))
vi.mock('@/lib/services/media-screener', () => ({ USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')" }))
vi.mock('@/lib/services/media-integrity', () => ({ captureAssetSnapshot: vi.fn() }))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: mock.digest }))
vi.mock('@/lib/media/spec', () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/paths', () => ({
  INBOX_DIR: '/synthetic/media/inbox', INBOX_PERSON_DIR: '/synthetic/media/inbox_person',
  UPLOAD_DIR: '/synthetic/media/uploads', relativeToProject: (p: string) => p,
  isInsideMedia: (p: string) => p.startsWith('/synthetic/media/') && !p.split('/').includes('..'),
  ensureMediaDirs: () => { mock.forbidden.push('mkdir'); throw new Error('Unexpected mkdir') },
}))
// Exercise the real pure rules; only decoding and filesystem IO are synthetic.
vi.mock('@/lib/media/image-prep', async () => ({
  ...await import('../src/lib/media/image-prep'), readImageInfo: mock.image,
}))
vi.mock('sharp', () => ({ default: () => { mock.forbidden.push('sharp'); throw new Error('Unexpected decode') } }))
vi.mock('node:fs/promises', () => ({
  default: new Proxy({ stat: mock.stat, realpath: mock.realpath, lstat: mock.lstat, unlink: mock.unlink }, {
    get(target, key) {
      if (key in target) return target[key as keyof typeof target]
      return () => { mock.forbidden.push(String(key)); throw new Error(`Unexpected fs.${String(key)}`) }
    },
  }),
}))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logError: vi.fn(), logWarn: vi.fn() }))

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const asset = (id: number) => db.prepare('SELECT * FROM media_assets WHERE id=?').get(id) as MediaAssetRow
const post = (id: number) => db.prepare('SELECT * FROM posts WHERE id=?').get(id)
const attachments = () => db.prepare('SELECT * FROM post_media ORDER BY id').all()

function archived() {
  const p = '/synthetic/media/uploads/source.png'
  const bytes = Buffer.from('archived browser upload')
  mock.files.set(p, bytes)
  return Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,status,source_sha256,
    deleted_at,screen_state,screen_reason,screen_flags,screened_at,variation_attempts,subject,category,note,import_key)
    VALUES ('source.png',?,'image',?,'inbox',?,'2026-01-14T10:00:00Z','passed','human pass',
      '["human-flag"]','2026-01-13T10:00:00Z',2,'scene','food','human note','browser-upload-key')`)
    .run(p, bytes.length, digest(bytes)).lastInsertRowid)
}

function addPost(status = 'approved') {
  return Number(db.prepare(`INSERT INTO posts(type,status,text,media_type,content_revision,
    threads_container_id,container_fingerprint,content_checked_at,publish_checked_at)
    VALUES ('post',?,'original caption','IMAGE',7,'container','fingerprint','content checked','publish checked')`)
    .run(status).lastInsertRowid)
}

function variant(id: number) {
  const p = '/synthetic/media/generated/variant.png'
  const bytes = Buffer.from('immutable variant')
  mock.files.set(p, bytes)
  const v = Number(db.prepare('INSERT INTO media_variants(asset_id,source_sha256,sha256,path) VALUES (?,?,?,?)')
    .run(id, asset(id).source_sha256, digest(bytes), p).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(v, id)
  return v
}

function link(postId: number, id: number, legacy = false) {
  const a = asset(id)
  const v = db.prepare('SELECT * FROM media_variants WHERE id=?').get(a.active_variant_id) as { path: string; sha256: string } | undefined
  db.prepare(`INSERT INTO post_media(post_id,asset_id,variant_id,kind,local_path,generated_path,source_sha256,media_sha256,alt_text,r2_key,r2_url)
    VALUES (?,?,?,'image',?,?,?,?, 'original alt','original key','original URL')`)
    .run(postId, legacy ? null : id, a.active_variant_id, a.path, v?.path ?? null, a.source_sha256, v?.sha256 ?? a.source_sha256)
}

function pauseDigest() {
  let started!: () => void
  let release!: () => void
  const waiting = new Promise<void>((r) => { started = r })
  const gate = new Promise<void>((r) => { release = r })
  const read = mock.digest.getMockImplementation()!
  mock.digest.mockImplementationOnce(async (p: string) => {
    const hash = await read(p)
    started()
    await gate
    return hash
  })
  return { waiting, release }
}

beforeEach(() => {
  mock.files.clear()
  mock.forbidden.length = 0
  mock.recover.mockReset().mockReturnValue(0)
  mock.realpath.mockReset().mockImplementation(async (p: string) => {
    if (!mock.files.has(p)) throw new Error('ENOENT')
    return p
  })
  mock.lstat.mockReset().mockImplementation(async (p: string) => {
    if (!mock.files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { isFile: () => true, isSymbolicLink: () => false }
  })
  mock.unlink.mockReset().mockImplementation(async (p: string) => {
    if (!p.startsWith('/synthetic/media/')) { mock.forbidden.push(`unlink:${p}`); throw new Error('Unsafe unlink') }
    if (!mock.files.delete(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  mock.stat.mockReset().mockImplementation(async (p: string) => {
    const bytes = mock.files.get(p)
    if (!bytes) throw new Error('ENOENT')
    return { size: bytes.length, isFile: () => true }
  })
  mock.digest.mockReset().mockImplementation(async (p: string) => {
    const bytes = mock.files.get(p)
    if (!bytes) throw new Error('ENOENT')
    return digest(bytes)
  })
  mock.image.mockReset().mockImplementation(async (p: string) => {
    if (!mock.files.has(p)) throw new Error('Unreadable image')
    return { width: 640, height: 640, format: 'png', bytes: mock.files.get(p)!.length }
  })
})

afterEach(() => {
  expect(mock.forbidden).toEqual([])
  expect(media.enqueueVariation).not.toHaveBeenCalled()
  expect(media.queued.size).toBe(0)
  expect(api.createContainer).not.toHaveBeenCalled()
  expect(api.publishContainer).not.toHaveBeenCalled()
})

describe('archived asset restore', () => {
  it('restores a keyed private upload without copying or changing source identity, metadata or variant history', async () => {
    const id = archived()
    variant(id)
    const before = asset(id)
    const files = new Map(mock.files)
    const registry = db.prepare('SELECT * FROM media_variants').all()
    expect(listAssets()).toEqual([])
    expect(await restoreAsset(id)).toMatchObject({ ok: true })
    expect(asset(id)).toEqual({ ...before, deleted_at: null })
    expect(listAssets()).toEqual([asset(id)])
    expect(mock.image).toHaveBeenCalledWith(before.path)
    expect(mock.digest.mock.calls.map(([p]) => p)).toEqual([before.path, '/synthetic/media/generated/variant.png', before.path])
    expect(mock.files).toEqual(files)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(registry)
  })

  it('returns a deleted set-aside photo to the set-aside list, not to the posting pool', async () => {
    const id = archived()
    db.prepare("UPDATE media_assets SET set_aside_at='2026-09-28T00:00:00Z' WHERE id=?").run(id)
    expect(await restoreAsset(id)).toEqual({ ok: true, message: '보관한 사진에 복원했습니다. 글에는 쓰이지 않습니다.' })
    expect(asset(id)).toMatchObject({ deleted_at: null, set_aside_at: '2026-09-28T00:00:00Z', status: 'inbox' })
    expect(listUsableAssets()).toEqual([])
  })

  it('is a no-op for a visible asset and fails for an unknown ID without file IO', async () => {
    const id = archived()
    db.prepare('UPDATE media_assets SET deleted_at=NULL WHERE id=?').run(id)
    const before = asset(id)
    expect((await restoreAsset(id)).ok).toBe(true)
    expect((await restoreAsset(id + 1)).ok).toBe(false)
    expect(asset(id)).toEqual(before)
    expect(mock.realpath).not.toHaveBeenCalled()
    expect(mock.digest).not.toHaveBeenCalled()
  })

  it('recovers a stale lease before taking the archived row snapshot', async () => {
    const id = archived()
    db.prepare("UPDATE media_assets SET variation_token='stale',variation_started_at='old' WHERE id=?").run(id)
    mock.recover.mockImplementationOnce((assetId: number) => {
      expect(assetId).toBe(id)
      db.prepare('UPDATE media_assets SET variation_token=NULL,variation_started_at=NULL WHERE id=?').run(id)
      return 1
    })
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(mock.recover).toHaveBeenCalledWith(id)
    expect(asset(id)).toMatchObject({ deleted_at: null, variation_token: null, variation_started_at: null })
  })

  it.each(['inbox', 'reserved', 'used', 'missing', 'rejected'] as const)('preserves exact use ownership when restoring status %s', async (status) => {
    const id = archived()
    const owner = status === 'reserved' || status === 'used' ? addPost(status === 'used' ? 'published' : 'approved') : null
    const usedAt = status === 'used' ? '2026-01-12T10:00:00Z' : null
    db.prepare('UPDATE media_assets SET status=?,used_by_post_id=?,used_at=? WHERE id=?').run(status, owner, usedAt, id)
    const before = asset(id)
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(asset(id)).toEqual({ ...before, deleted_at: null, status: status === 'used' ? 'used' : owner ? 'reserved' : 'inbox' })
    if (status === 'used') expect(listUsableAssets()).toEqual([])
  })

  it('does not make an ownerless used asset reusable', async () => {
    const id = archived()
    db.prepare("UPDATE media_assets SET status='used',used_at='original use' WHERE id=?").run(id)
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(asset(id)).toMatchObject({ status: 'used', used_by_post_id: null, used_at: 'original use' })
    expect(listUsableAssets()).toEqual([])
  })

  it.each([false, true])('invalidates current linked approval (legacy path: %s), never published history', async (legacy) => {
    const id = archived()
    variant(id)
    const current = addPost()
    const published = addPost('published')
    link(current, id, legacy)
    link(published, id)
    const history = post(published)
    const bindings = attachments()
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(post(current)).toMatchObject({ status: 'pending', content_revision: 8, text: 'original caption',
      threads_container_id: null, container_fingerprint: null, publish_checked_at: null })
    expect(post(published)).toEqual(history)
    expect(attachments()).toEqual(bindings)
    const restored = post(current)
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(post(current)).toEqual(restored)
  })

  it.each(['inbox', 'used'] as const)('changed source clears screening and active variant but preserves registry and %s usage', async (status) => {
    const id = archived()
    variant(id)
    const published = addPost('published')
    const current = addPost()
    link(published, id)
    link(current, id)
    db.prepare('UPDATE media_assets SET status=?,used_by_post_id=?,used_at=? WHERE id=?')
      .run(status, status === 'used' ? published : null, status === 'used' ? 'original use' : null, id)
    const before = asset(id)
    const history = post(published)
    const bindings = attachments()
    const registry = db.prepare('SELECT * FROM media_variants').all()
    const bytes = Buffer.from('replacement source bytes')
    mock.files.set(before.path, bytes)
    const files = new Map(mock.files)
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(asset(id)).toMatchObject({ deleted_at: null, source_sha256: digest(bytes), bytes: bytes.length,
      active_variant_id: null, screen_state: 'pending', screened_at: null, screen_flags: null, screen_reason: null,
      variation_attempts: 0, status, used_by_post_id: before.used_by_post_id, used_at: before.used_at,
      path: before.path, import_key: before.import_key, category: before.category, subject: before.subject })
    expect(post(current)).toMatchObject({ status: 'pending', content_revision: 8 })
    expect(post(published)).toEqual(history)
    expect(attachments()).toEqual(bindings)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(registry)
    expect(mock.files).toEqual(files)
    expect(listUsableAssets()).toEqual([])
  })

  it.each(['missing', 'hash', 'source', 'owner', 'outside'])('clears a %s variant pointer without deleting registry or published bindings', async (damage) => {
    const id = archived()
    const v = variant(id)
    const published = addPost('published')
    link(published, id)
    if (damage === 'missing') mock.files.delete('/synthetic/media/generated/variant.png')
    if (damage === 'hash') mock.files.set('/synthetic/media/generated/variant.png', Buffer.from('damaged'))
    if (damage === 'source') db.prepare("UPDATE media_variants SET source_sha256='obsolete' WHERE id=?").run(v)
    if (damage === 'owner') {
      const other = Number(db.prepare("INSERT INTO media_assets(filename,path,kind) VALUES ('other.png','/synthetic/media/other.png','image')").run().lastInsertRowid)
      db.prepare('UPDATE media_variants SET asset_id=? WHERE id=?').run(other, v)
    }
    if (damage === 'outside') mock.realpath.mockImplementation(async (p: string) => p.includes('/generated/') ? '/outside/variant.png' : p)
    const registry = db.prepare('SELECT * FROM media_variants').all()
    const history = post(published)
    const bindings = attachments()
    const before = asset(id)
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(asset(id)).toEqual({ ...before, deleted_at: null, active_variant_id: null })
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(registry)
    expect(post(published)).toEqual(history)
    expect(attachments()).toEqual(bindings)
  })

  it.each(['missing', 'unreadable', 'decode', 'empty', 'directory', 'dimensions', 'outside', 'symlink'])('leaves %s source archived and releases its lease', async (failure) => {
    const id = archived()
    const current = addPost()
    link(current, id)
    if (failure === 'missing') mock.files.delete(asset(id).path)
    if (failure === 'unreadable') mock.digest.mockRejectedValueOnce(new Error('EACCES'))
    if (failure === 'decode') mock.image.mockRejectedValueOnce(new Error('Truncated image'))
    if (failure === 'empty') mock.stat.mockResolvedValueOnce({ size: 0, isFile: () => true })
    if (failure === 'directory') mock.stat.mockResolvedValueOnce({ size: 100, isFile: () => false })
    if (failure === 'dimensions') mock.image.mockResolvedValueOnce({ width: 1, height: 1, format: 'png', bytes: 10 })
    if (failure === 'outside') db.prepare("UPDATE media_assets SET path='/outside/source.png' WHERE id=?").run(id)
    if (failure === 'symlink') mock.realpath.mockResolvedValueOnce('/outside/source.png')
    const before = asset(id)
    const originalPost = post(current)
    const bindings = attachments()
    expect((await restoreAsset(id)).ok).toBe(false)
    expect(asset(id)).toEqual(before)
    expect(post(current)).toEqual(originalPost)
    expect(attachments()).toEqual(bindings)
  })

  it.each([false, true])('validates video readability/hash and size without image decoding (oversize: %s)', async (oversize) => {
    const id = archived()
    const videoPath = '/synthetic/media/uploads/video.mp4'
    mock.files.set(videoPath, mock.files.get(asset(id).path)!)
    mock.files.delete(asset(id).path)
    db.prepare("UPDATE media_assets SET filename='video.mp4',path=?,kind='video',screen_state='skipped' WHERE id=?").run(videoPath, id)
    const before = asset(id)
    if (oversize) mock.stat.mockResolvedValueOnce({ size: 2 * 1024 * 1024 * 1024, isFile: () => true })
    expect((await restoreAsset(id)).ok).toBe(!oversize)
    expect(asset(id)).toEqual(oversize ? before : { ...before, deleted_at: null })
    expect(mock.digest).toHaveBeenCalledWith(videoPath)
    expect(mock.image).not.toHaveBeenCalled()
  })

  it('treats a legacy NULL hash as unverified source and clears the unproven active variant', async () => {
    const id = archived()
    variant(id)
    db.prepare('UPDATE media_assets SET source_sha256=NULL WHERE id=?').run(id)
    const registry = db.prepare('SELECT * FROM media_variants').all()
    expect((await restoreAsset(id)).ok).toBe(true)
    expect(asset(id)).toMatchObject({ source_sha256: digest(mock.files.get(asset(id).path)!), active_variant_id: null,
      screen_state: 'pending', screened_at: null, screen_reason: null, screen_flags: null })
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(registry)
  })

  it.each(['jpeg', 'webp', 'gif'])('keeps a PNG source archived when decoded format is %s', async (format) => {
    const id = archived()
    const before = asset(id)
    mock.image.mockResolvedValueOnce({ width: 640, height: 640, format, bytes: 100 })
    expect((await restoreAsset(id)).ok).toBe(false)
    expect(asset(id)).toEqual(before)
  })
})

describe('restore lease and snapshot races', () => {
  it('blocks parallel restores and archive until the restore-prefixed lease is released', async () => {
    const id = archived()
    const current = addPost()
    link(current, id)
    const pause = pauseDigest()
    const first = restoreAsset(id)
    await pause.waiting
    try {
      expect(asset(id).variation_token).toMatch(/^restore:[0-9a-f-]{36}$/)
      expect(asset(id).variation_started_at).not.toBeNull()
      expect((await restoreAsset(id)).ok).toBe(false)
      expect((await trashAsset(id)).ok).toBe(false)
      expect(mock.digest).toHaveBeenCalledTimes(1)
    } finally { pause.release() }
    expect((await first).ok).toBe(true)
    expect(post(current)).toMatchObject({ status: 'pending', content_revision: 8 })
    expect(asset(id)).toMatchObject({ deleted_at: null, variation_token: null, variation_started_at: null })
    expect((await trashAsset(id)).ok).toBe(true)
    expect(asset(id).deleted_at).not.toBeNull()
  })

  it.each(['rearchive', 'owner', 'lease', 'source', 'path', 'status', 'screen', 'screened', 'variant'])('does not overwrite a newer %s snapshot during file verification', async (change) => {
    const id = archived()
    const v = variant(id)
    const owner = addPost()
    link(owner, id)
    const originalPost = post(owner)
    const pause = pauseDigest()
    const restoring = restoreAsset(id)
    await pause.waiting
    if (change === 'rearchive') db.prepare("UPDATE media_assets SET deleted_at='new archive decision' WHERE id=?").run(id)
    if (change === 'owner') db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(addPost(), id)
    if (change === 'lease') db.prepare("UPDATE media_assets SET variation_token='new-owner',variation_started_at='new-start' WHERE id=?").run(id)
    if (change === 'source') db.prepare("UPDATE media_assets SET source_sha256='new source identity' WHERE id=?").run(id)
    if (change === 'path') db.prepare("UPDATE media_assets SET path='/synthetic/media/uploads/new.png' WHERE id=?").run(id)
    if (change === 'status') db.prepare("UPDATE media_assets SET status='rejected' WHERE id=?").run(id)
    if (change === 'screen') db.prepare("UPDATE media_assets SET screen_state='blocked' WHERE id=?").run(id)
    if (change === 'screened') db.prepare("UPDATE media_assets SET screened_at='new screening' WHERE id=?").run(id)
    if (change === 'variant') db.prepare('UPDATE media_assets SET active_variant_id=NULL WHERE id=? AND active_variant_id=?').run(id, v)
    const newer = asset(id)
    pause.release()
    expect((await restoring).ok).toBe(false)
    expect(asset(id)).toEqual(change === 'lease' ? newer : { ...newer, variation_token: null, variation_started_at: null })
    expect(post(owner)).toEqual(originalPost)
  })

  it('keeps the asset archived if source bytes change between the two hash reads', async () => {
    const id = archived()
    const before = asset(id)
    const pause = pauseDigest()
    const restoring = restoreAsset(id)
    await pause.waiting
    mock.files.set(before.path, Buffer.from('replacement during verification'))
    pause.release()
    expect((await restoring).ok).toBe(false)
    expect(asset(id)).toEqual(before)
  })

  it.each(['generation', 'publishing', 'uncertain', 'legacy-container'])('checks %s protection before and after async verification', async (protection) => {
    const id = archived()
    const current = addPost()
    link(current, id)
    const before = asset(id)
    const pause = pauseDigest()
    const restoring = restoreAsset(id)
    await pause.waiting
    if (protection === 'generation') db.prepare("UPDATE posts SET generation_token='new lease' WHERE id=?").run(current)
    if (protection === 'publishing') db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(current)
    if (protection === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(current)
    if (protection === 'legacy-container') db.prepare('UPDATE posts SET container_fingerprint=NULL WHERE id=?').run(current)
    const protectedPost = post(current)
    pause.release()
    expect((await restoring).ok).toBe(false)
    expect(asset(id)).toEqual(before)
    expect(post(current)).toEqual(protectedPost)
    mock.realpath.mockClear()
    expect((await restoreAsset(id)).ok).toBe(false)
    expect(mock.realpath).not.toHaveBeenCalled()
  })
})

describe('archive purge', () => {
  function refined(id: number) {
    const base = variant(id)
    const p = '/synthetic/media/generated/refined.png'
    const bytes = Buffer.from('refined variant')
    mock.files.set(p, bytes)
    const child = Number(db.prepare(`INSERT INTO media_variants(asset_id,source_sha256,sha256,path,parent_variant_id,guide)
      VALUES (?,?,?,?,?, 'synthetic guide')`).run(id, asset(id).source_sha256, digest(bytes), p, base).lastInsertRowid)
    db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(child, id)
  }
  function visible() {
    const p = '/synthetic/media/inbox/visible.png'
    mock.files.set(p, Buffer.from('visible'))
    return Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,status,source_sha256)
      VALUES ('visible.png',?,'image','inbox','visible-hash')`).run(p).lastInsertRowid)
  }

  it('deletes an unreferenced archived asset, its variant chain and files, and unlinks its studio receipt', async () => {
    const id = archived()
    refined(id)
    const keep = visible()
    const job = Number(db.prepare(`INSERT INTO studio_jobs(status,source_path,source_name,prompt,model,out_dir)
      VALUES ('done','/synthetic/media/studio/_source/s.png','s.png','p','m','/synthetic/media/studio/out')`).run().lastInsertRowid)
    db.prepare(`INSERT INTO studio_images(job_id,path,sent_asset_id) VALUES (?, '/synthetic/media/studio/out/1.png', ?)`).run(job, id)
    expect(await purgeArchivedAssets()).toEqual({ ok: true, message: '1개를 완전히 삭제했습니다.', purged: 1, kept: 0, failed: 0 })
    expect(asset(id)).toBeUndefined()
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_variants').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT sent_asset_id FROM studio_images').get()).toEqual({ sent_asset_id: null })
    expect([...mock.files.keys()]).toEqual(['/synthetic/media/inbox/visible.png'])
    expect(asset(keep).deleted_at).toBeNull()
    expect(await purgeArchivedAssets()).toMatchObject({ ok: true, message: '삭제함이 이미 비어 있습니다.', purged: 0 })
  })

  it('deletes the original from origin/<folder> and the variant from generated/<folder> once photos are sorted into folders', async () => {
    const src = '/synthetic/media/origin/inbox_person/sorted.png'
    const srcBytes = Buffer.from('sorted original')
    mock.files.set(src, srcBytes)
    const id = Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,status,source_sha256,deleted_at,subject)
      VALUES ('sorted.png',?,'image',1,'inbox',?,'2026-01-14T10:00:00Z','person')`).run(src, digest(srcBytes)).lastInsertRowid)
    const out = '/synthetic/media/generated/inbox_person/asset-sorted.png'
    const outBytes = Buffer.from('sorted variant')
    mock.files.set(out, outBytes)
    const v = Number(db.prepare(`INSERT INTO media_variants(asset_id,source_sha256,sha256,path) VALUES (?,?,?,?)`)
      .run(id, digest(srcBytes), digest(outBytes), out).lastInsertRowid)
    db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(v, id)
    expect(await purgeArchivedAssets()).toMatchObject({ ok: true, purged: 1 })
    expect(mock.files.has(src)).toBe(false)
    expect(mock.files.has(out)).toBe(false)
  })

  it.each(['published', 'legacy-path', 'variant-path', 'owner'])('keeps rows and files referenced by %s post history', async (reference) => {
    const id = archived()
    variant(id)
    const owner = addPost('published')
    if (reference === 'owner') db.prepare("UPDATE media_assets SET status='used',used_by_post_id=? WHERE id=?").run(owner, id)
    else link(owner, id, reference === 'legacy-path')
    if (reference === 'variant-path') db.prepare('UPDATE post_media SET asset_id=NULL, variant_id=NULL, local_path=?').run('/synthetic/elsewhere.png')
    const before = asset(id)
    const files = new Map(mock.files)
    expect(await purgeArchivedAssets()).toEqual({
      ok: true, message: '0개를 완전히 삭제했습니다. 1개는 글에 쓰였거나 처리 중이라 남겼습니다.', purged: 0, kept: 1, failed: 0,
    })
    expect(asset(id)).toEqual(before)
    expect(mock.files).toEqual(files)
    expect(mock.unlink).not.toHaveBeenCalled()
  })

  it('skips an asset held by another lease without touching files', async () => {
    const id = archived()
    db.prepare("UPDATE media_assets SET variation_token='restore:other', variation_started_at='2026-01-15T00:00:00Z' WHERE id=?").run(id)
    expect(await purgeArchivedAssets()).toMatchObject({ purged: 0, kept: 1 })
    expect(asset(id).variation_token).toBe('restore:other')
    expect(mock.unlink).not.toHaveBeenCalled()
  })

  it('keeps the row and releases its lease when a file cannot be removed, then finishes on retry', async () => {
    const id = archived()
    variant(id)
    mock.unlink.mockImplementationOnce(async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) })
    expect(await purgeArchivedAssets()).toMatchObject({ ok: false, purged: 0, failed: 1 })
    expect(asset(id)).toMatchObject({ variation_token: null, deleted_at: expect.any(String) })
    expect(mock.files.has('/synthetic/media/uploads/source.png')).toBe(true)
    expect(await purgeArchivedAssets()).toMatchObject({ ok: true, purged: 1 })
    expect(asset(id)).toBeUndefined()
    expect(mock.files.size).toBe(0)
  })

  it('treats already-missing files as removed and never unlinks outside media', async () => {
    const gone = archived()
    mock.files.clear()
    const outside = Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,status,deleted_at)
      VALUES ('x.png','/synthetic/other/x.png','image','inbox','2026-01-14T10:00:00Z')`).run().lastInsertRowid)
    expect(await purgeArchivedAssets()).toMatchObject({ ok: false, purged: 1, failed: 1 })
    expect(asset(gone)).toBeUndefined()
    expect(asset(outside)).toMatchObject({ variation_token: null })
    expect(mock.unlink).not.toHaveBeenCalledWith('/synthetic/other/x.png')
  })

  // 2026-12-13: 게시 확인한 인물 사진은 confirmed_variant_id 도 변형본을 가리켜 변형본 행을 못 지웠다 (FOREIGN KEY)
  it('purges a confirmed person photo whose confirmation still points at its variant', async () => {
    const id = archived()
    const v = variant(id)
    db.prepare("UPDATE media_assets SET subject='person', confirmed_variant_id=? WHERE id=?").run(v, id)
    expect(await purgeArchivedAssets()).toMatchObject({ ok: true, purged: 1, kept: 0, failed: 0 })
    expect(asset(id)).toBeUndefined()
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_variants').get()).toEqual({ n: 0 })
    expect(mock.files.size).toBe(0)
  })
})

// 2026-12-13 사용자: 삭제함 없이 바로 지운다
describe('photo delete', () => {
  function photo(name: string, status = 'inbox') {
    const p = `/synthetic/media/inbox/${name}`
    const bytes = Buffer.from(`photo ${name}`)
    mock.files.set(p, bytes)
    return Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,status,source_sha256,screen_state,subject)
      VALUES (?,?,'image',?,?,?,'skipped','scene')`).run(name, p, bytes.length, status, digest(bytes)).lastInsertRowid)
  }

  it('removes an inbox photo, its copy and files for good, hides a used one and removes its files too, and keeps a reserved one', async () => {
    const gone = photo('gone.png')
    variant(gone)
    const used = photo('used.png', 'used')
    db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(addPost('published'), used)
    const held = photo('held.png', 'reserved')
    db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(addPost('pending'), held)
    const other = photo('other.png')
    expect(await deletePhotos([gone, used, held, gone])).toEqual({ deleted: 2, kept: 1 })
    expect(asset(gone)).toBeUndefined()
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_variants').get()).toEqual({ n: 0 })
    expect(asset(used)).toMatchObject({ status: 'used', deleted_at: expect.any(String) })
    expect(asset(held)).toMatchObject({ status: 'reserved', deleted_at: null })
    expect(asset(other).deleted_at).toBeNull()
    // 2026-12-14: 올라간 사진도 파일은 지운다 — 글이 가리키는 기록(행)만 숨겨 둔다
    expect([...mock.files.keys()].sort()).toEqual(['/synthetic/media/inbox/held.png', '/synthetic/media/inbox/other.png'])
    // 이미 지운 것과 쿠팡 상품 사진은 세지 않는다
    db.prepare("UPDATE media_assets SET category='coupang' WHERE id=?").run(other)
    expect(await deletePhotos([used, other])).toEqual({ deleted: 0, kept: 0 })
    expect(asset(other).deleted_at).toBeNull()
  })
})

describe('bulk delete', () => {
  it('moves every listed photo to the archive but keeps photos reserved by a pending post', async () => {
    const add = (status: string, name: string) => Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,status,screen_state,subject,category)
      VALUES (?,?,'image',?,'passed','scene','travel_abroad')`).run(name, `/synthetic/media/inbox/${name}`, status).lastInsertRowid)
    const a = add('inbox', 'a.png')
    const b = add('inbox', 'b.png')
    const held = add('reserved', 'c.png')
    const other = add('inbox', 'd.png')
    const r = await trashAssets([a, b, held, a])
    expect(r).toEqual({ deleted: 2, reserved: 1, kept: [held], error: null })
    expect([a, b].map((id) => asset(id).deleted_at)).not.toContain(null)
    expect(asset(held)).toMatchObject({ deleted_at: null, status: 'reserved' })
    expect(asset(other).deleted_at).toBeNull()
    // 이미 지운 것은 다시 세지 않는다
    expect(await trashAssets([a])).toMatchObject({ deleted: 0, kept: [] })
  })
})

describe('quarantine delete', () => {
  function blocked(name: string) {
    const p = `/synthetic/media/inbox/${name}`
    const bytes = Buffer.from(`blocked ${name}`)
    mock.files.set(p, bytes)
    return Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,status,source_sha256,screen_state,subject)
      VALUES (?,?,'image',?,'inbox',?,'blocked','scene')`).run(name, p, bytes.length, digest(bytes)).lastInsertRowid)
  }

  it('deletes quarantined photos and their variants for good without passing through the archive, and leaves other photos alone', async () => {
    const a = blocked('a.png')
    const b = blocked('b.png')
    variant(b)
    const pendingPost = addPost('pending')
    link(pendingPost, b)
    const passed = blocked('c.png')
    db.prepare("UPDATE media_assets SET screen_state='passed' WHERE id=?").run(passed)
    const r = await purgeBlockedAssets([a, b, passed])
    expect(r).toEqual({ purged: 2, kept: [passed], failed: 0 })
    expect([a, b].map(asset)).toEqual([undefined, undefined])
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_variants').get()).toEqual({ n: 0 })
    expect([...mock.files.keys()]).toEqual(['/synthetic/media/inbox/c.png'])
    // 붙어 있던 미게시 글은 보통 삭제처럼 첨부만 빠지고 다시 확인 대상이 된다
    expect(attachments()).toEqual([])
    expect(post(pendingPost)).toMatchObject({ status: 'pending' })
    expect(db.prepare("SELECT COUNT(*) AS n FROM media_assets WHERE deleted_at IS NOT NULL").get()).toEqual({ n: 0 })
  })

  it('keeps a quarantined photo that a published post used', async () => {
    const id = blocked('used.png')
    db.prepare("UPDATE media_assets SET status='used', used_by_post_id=? WHERE id=?").run(addPost('published'), id)
    expect(await purgeBlockedAssets([id])).toEqual({ purged: 0, kept: [id], failed: 0 })
    expect(asset(id)).toMatchObject({ status: 'used' })
    expect(mock.files.has('/synthetic/media/inbox/used.png')).toBe(true)
  })
})
