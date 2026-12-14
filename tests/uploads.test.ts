import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { revalidatePath } from 'next/cache'
import { db } from './setup'
import { saveUpload, scanInbox, recheck, restoreAsset, trashAsset, type MediaAssetRow } from '../src/lib/services/media-manager'
import { uploadMedia } from '../src/app/media/actions'
import * as actions from '../src/app/media/actions'
import { UploadForm } from '../src/app/media/upload-form'
import { ScanButton } from '../src/app/media/scan-button'
import { INBOX_DIR, UPLOAD_DIR } from '../src/lib/media/paths'
import { BROWSER_UPLOAD_MAX_FILE_BYTES as MAX, BROWSER_UPLOAD_MAX_TOTAL_BYTES, BROWSER_UPLOAD_MAX_FILES,
  SERVER_ACTION_BODY_SIZE, validateBrowserUploads } from '../src/lib/media/upload-rules'
import nextConfig from '../next.config'

const disk = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  open: vi.fn(), write: vi.fn(), close: vi.fn(), unlink: vi.fn(), readFile: vi.fn(), mkdir: vi.fn(), readdir: vi.fn(),
  digest: vi.fn(), stat: vi.fn(), realpath: vi.fn(), link: vi.fn(), access: vi.fn(),
}))

// Exercise the form's handlers/state without a browser, network or DOM dependency.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, pending: [] as Promise<void>[] }))
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.slots)) hooks.slots[index] = initial
    return [hooks.slots[index], (value: unknown) => {
      hooks.slots[index] = typeof value === 'function' ? value(hooks.slots[index]) : value
    }]
  },
  useRef: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.slots)) hooks.slots[index] = { current: initial }
    return hooks.slots[index]
  },
  useTransition: () => {
    const index = hooks.cursor++
    return [hooks.slots[index] ?? false, (run: () => Promise<void>) => {
      hooks.slots[index] = true
      hooks.pending.push(run().finally(() => { hooks.slots[index] = false }))
    }]
  },
}))

vi.mock('@/lib/services/media-manager', async () => import('../src/lib/services/media-manager'))
vi.mock('@/lib/media/paths', async () => import('../src/lib/media/paths'))
vi.mock('@/lib/media/spec', async () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/upload-rules', async () => import('../src/lib/media/upload-rules'))
vi.mock('@/lib/media/image-prep', async () => import('../src/lib/media/image-prep'))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: disk.digest }))
vi.mock('@/lib/services/media-screener', () => ({ USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')" }))
const copies = vi.hoisted(() => ({ apply: vi.fn() }))
vi.mock('@/lib/services/media-variants', () => ({
  recoverStuckVariations: vi.fn(), variationPath: vi.fn(), ensureVariation: vi.fn(), MAX_VARIATION_ATTEMPTS: 2,
  applyOriginalCopy: copies.apply,
}))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logError: vi.fn(), logWarn: vi.fn() }))
vi.mock('node:fs/promises', () => ({ default: disk }))

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const rows = () => db.prepare('SELECT * FROM media_assets ORDER BY id').all() as MediaAssetRow[]

async function image(format: 'png' | 'jpeg' | 'webp' = 'png') {
  return sharp({ create: { width: 640, height: 480, channels: 3, background: '#6a93c1' } })[format]().toBuffer()
}

function request(files: File[], keys = files.map(() => randomUUID()), subject = 'person') {
  const data = new FormData()
  files.forEach((file) => data.append('files', file))
  data.set('upload_keys', JSON.stringify(keys))
  data.set('subject', subject)
  return data
}

beforeEach(() => {
  copies.apply.mockReset().mockResolvedValue({ status: 'created', path: '/synthetic/copy.jpg' })
  vi.stubGlobal('React', React)
  hooks.slots.length = 0
  hooks.pending.length = 0
  hooks.cursor = 0
  disk.files.clear()
  disk.digest.mockReset().mockImplementation(async (p: string) => hash(disk.files.get(p)!))
  disk.stat.mockReset().mockImplementation(async (p: string) => {
    const bytes = disk.files.get(p)
    if (!bytes) throw new Error('Missing synthetic file')
    return { isFile: () => true, size: bytes.length }
  })
  disk.realpath.mockReset().mockImplementation(async (p: string) => {
    if (!disk.files.has(p)) throw new Error('Missing synthetic file')
    return p
  })
  disk.mkdir.mockReset().mockImplementation(async (dir: string) => {
    expect(dir.startsWith(path.join(process.cwd(), 'media') + path.sep)).toBe(true)
  })
  disk.open.mockReset().mockImplementation(async (p: string, flag: string) => {
    expect(path.dirname(p)).toBe(UPLOAD_DIR)
    expect(path.basename(p)).toMatch(/^[0-9a-f-]{36}\.(png|jpg|jpeg|mp4|mov)$/)
    expect(flag).toBe('wx')
    if (disk.files.has(p)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
    disk.files.set(p, Buffer.alloc(0))
    return { writeFile: (bytes: Buffer) => disk.write(p, bytes), close: disk.close }
  })
  disk.write.mockReset().mockImplementation(async (p: string, bytes: Buffer) => { disk.files.set(p, Buffer.from(bytes)) })
  disk.close.mockReset().mockResolvedValue(undefined)
  const ask = db.prepare.bind(db)
  disk.unlink.mockReset().mockImplementation(async (p: string) => {
    expect(path.dirname(p)).toBe(UPLOAD_DIR)
    expect(ask('SELECT id FROM media_assets WHERE path=?').get(p)).toBeUndefined()
    disk.files.delete(p)
  })
  // 2026-12-14: 올린 사진은 inbox 에 원래 이름으로 link 된다. 같은 이름이 있으면 덮어쓰지 않는다
  disk.link.mockReset().mockImplementation(async (from: string, to: string) => {
    expect(path.dirname(to)).toBe(INBOX_DIR)
    if (disk.files.has(to)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
    disk.files.set(to, disk.files.get(from)!)
  })
  disk.access.mockReset().mockImplementation(async (p: string) => {
    if (!disk.files.has(p)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  })
  disk.readFile.mockReset().mockImplementation(async (p: string) => {
    const bytes = disk.files.get(p)
    if (!bytes) throw new Error('Missing synthetic file')
    return Buffer.from(bytes)
  })
  disk.readdir.mockReset().mockImplementation(async (dir: string) => {
    // 2026-12-13: 인물 폴더(inbox_person)는 더 보지 않는다
    expect(dir).toBe(INBOX_DIR)
    return [...disk.files.keys()].filter((p) => path.dirname(p) === dir).map((p) => path.basename(p))
  })
})

describe('browser upload rules', () => {
  it('shares exact 20MB/40MB/20-file limits with the 48mb action envelope', () => {
    expect(MAX).toBe(20 * 1024 * 1024)
    expect(BROWSER_UPLOAD_MAX_TOTAL_BYTES).toBe(40 * 1024 * 1024)
    expect(BROWSER_UPLOAD_MAX_FILES).toBe(20)
    expect(SERVER_ACTION_BODY_SIZE).toBe('48mb')
    expect(nextConfig.experimental?.serverActions?.bodySizeLimit).toBe('48mb')
    expect(validateBrowserUploads([{ name: 'a.png', size: MAX }, { name: 'b.mov', size: MAX }])).toBeNull()
    expect(validateBrowserUploads([{ name: 'a.png', size: MAX }, { name: 'b.mov', size: MAX }, { name: 'c.jpg', size: 1 }])).toContain('40MB')
    expect(validateBrowserUploads([{ name: 'large.mov', size: MAX + 1 }])).toContain('Finder')
    expect(validateBrowserUploads(Array.from({ length: 20 }, () => ({ name: 'a.JPG', size: 1 })))).toBeNull()
    expect(validateBrowserUploads(Array.from({ length: 21 }, () => ({ name: 'a.jpg', size: 1 })))).toContain('20')
  })

  it.each([
    [], [{ name: 'empty.png', size: 0 }], [{ name: 'x.png', size: -1 }], [{ name: 'x.png', size: NaN }],
    [{ name: 'x.png', size: 1.2 }], [{ name: '../x.png', size: 1 }], [{ name: 'dir\\x.png', size: 1 }],
    [{ name: 'bad\0.png', size: 1 }], [{ name: 'x.webp', size: 1 }],
  ])('rejects invalid descriptors %j', (...files) => {
    expect(validateBrowserUploads(files)).not.toBeNull()
  })

  it('supports Studio images-only checks without imposing a single-file policy', () => {
    expect(validateBrowserUploads([{ name: 'a.png', size: 1 }, { name: 'b.JPEG', size: 1 }], { imagesOnly: true })).toBeNull()
    expect(validateBrowserUploads([{ name: 'a.mp4', size: 1 }], { imagesOnly: true })).not.toBeNull()
  })
})

describe('upload action', () => {
  it.each(['single', 'total', 'count'])('rejects the entire %s oversized batch before any arrayBuffer or file IO', async (mode) => {
    const files = mode === 'count' ? Array.from({ length: 21 }, () => new File(['x'], 'x.png'))
      : [new File(['small'], 'small.png'), new File(['large'], 'large.mov')]
    if (mode === 'single') Object.defineProperty(files[1], 'size', { value: MAX + 1 })
    if (mode === 'total') {
      Object.defineProperty(files[0], 'size', { value: MAX })
      Object.defineProperty(files[1], 'size', { value: MAX })
      files.push(new File(['x'], 'third.png'))
    }
    const reads = files.map((file) => vi.spyOn(file, 'arrayBuffer'))
    const result = await uploadMedia(null, request(files))
    expect(result.ok).toBe(false)
    expect(result.files.map((file) => file.index)).toEqual(files.map((_, index) => index))
    reads.forEach((read) => expect(read).not.toHaveBeenCalled())
    expect(disk.open).not.toHaveBeenCalled()
    expect(rows()).toEqual([])
  })

  it.each(['missing', 'json', 'shape', 'count', 'duplicate', 'string-file', 'empty-file'])('rejects %s input before reading', async (mode) => {
    const file = new File(['synthetic'], 'test.png')
    const read = vi.spyOn(file, 'arrayBuffer')
    const data = request([file])
    if (mode === 'missing') data.delete('upload_keys')
    if (mode === 'json') data.set('upload_keys', '{')
    if (mode === 'shape') data.set('upload_keys', '["not-a-uuid"]')
    if (mode === 'count') data.set('upload_keys', '[]')
    if (mode === 'duplicate') {
      data.append('files', file)
      const key = randomUUID()
      data.set('upload_keys', JSON.stringify([key, key]))
    }
    if (mode === 'string-file') data.append('files', 'not a file')
    if (mode === 'empty-file') data.append('files', new File([], 'empty.png'))
    expect((await uploadMedia(null, data)).ok).toBe(false)
    expect(read).not.toHaveBeenCalled()
    expect(disk.open).not.toHaveBeenCalled()
  })

  it('keeps original indices for duplicate names and continues after per-file read/decode failures', async () => {
    const png = await image()
    const files = [new File([png], 'same.png'), new File(['bad'], 'same.png'), new File([png], 'same.png'), new File([png], 'last.png')]
    vi.spyOn(files[2], 'arrayBuffer').mockRejectedValueOnce(new Error('Synthetic read failure'))
    const keys = files.map(() => randomUUID())
    const result = await uploadMedia(null, request(files, keys))
    expect(result.ok).toBe(false)
    expect(result.files.map(({ index, ok }) => ({ index, ok }))).toEqual([
      { index: 0, ok: true }, { index: 1, ok: false }, { index: 2, ok: false }, { index: 3, ok: true },
    ])
    expect(result.files[0].assetId).toBe(rows()[0].id)
    expect(result.files[2].message).toContain('Synthetic read failure')
    expect(rows()).toHaveLength(2)
    const retry = await uploadMedia(null, request([files[2]], [keys[2]]))
    expect(retry).toMatchObject({ ok: true, files: [{ index: 0, ok: true }] })
    expect(rows()).toHaveLength(3)
  })

  it('makes retry after an unknown/lost response idempotent, including a cache refresh failure', async () => {
    const data = request([new File([await image()], 'photo.png')])
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error('cache refresh failed') })
    await uploadMedia(null, data) // Simulate the response never reaching the client.
    const before = rows()
    const retry = await uploadMedia(null, data)
    expect(retry).toMatchObject({ ok: true, files: [{ ok: true, assetId: before[0].id }] })
    expect(rows()).toEqual(before)
    expect(disk.files.size).toBe(1)
    expect(disk.open).toHaveBeenCalledTimes(1)
  })
})

describe('exclusive, immutable upload storage', () => {
  it('retains exact raw 20MB image bytes, hash and display name without resizing', async () => {
    const png = await image()
    const bytes = Buffer.concat([png, Buffer.alloc(MAX - png.length)])
    const result = await saveUpload('Original.PNG', bytes, 'person', { importKey: randomUUID() })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.asset).toMatchObject({ filename: 'Original.PNG', bytes: MAX, source_sha256: hash(bytes), subject: 'person' })
    expect(result.asset.import_fingerprint).toBe(hash(Buffer.from(JSON.stringify([1, hash(bytes), 'Original.PNG', 'person']))))
    // 2026-12-14: 올린 사진은 inbox 에 원래 이름으로 남고, 임시 사본은 지운다
    expect(result.asset.path).toBe(path.join(INBOX_DIR, 'Original.png'))
    expect(disk.files.get(result.asset.path)?.equals(bytes)).toBe(true)
    expect([...disk.files.keys()]).toEqual([result.asset.path])
    expect(disk.mkdir).toHaveBeenCalledWith(UPLOAD_DIR, { recursive: true })
  })

  it('reuses a concurrent same-key winner and removes only the loser copy', async () => {
    const bytes = await image()
    const importKey = randomUUID()
    const results = await Promise.all([saveUpload('one.png', bytes, 'person', { importKey }), saveUpload('one.png', bytes, 'person', { importKey })])
    expect(results.every((result) => result.ok)).toBe(true)
    expect(results.filter((result) => result.ok && result.reused)).toHaveLength(1)
    expect(rows()).toHaveLength(1)
    expect(disk.open).toHaveBeenCalledTimes(2)
    // 이긴 쪽의 임시 사본과 진 쪽의 사본
    expect(disk.unlink).toHaveBeenCalledTimes(2)
    expect([...disk.files.keys()]).toEqual([rows()[0].path])
  })

  it('handles the migration partial unique index as well as the fresh-schema constraint', async () => {
    db.exec('CREATE TABLE keyed_uploads AS SELECT * FROM media_assets WHERE 0')
    db.exec('CREATE UNIQUE INDEX keyed_import_key ON keyed_uploads(import_key) WHERE import_key IS NOT NULL')
    const insert = db.prepare('INSERT INTO keyed_uploads(import_key) VALUES (?) ON CONFLICT(import_key) WHERE import_key IS NOT NULL DO NOTHING')
    expect(insert.run(randomUUID()).changes).toBe(1)
    const key = randomUUID()
    expect(insert.run(key).changes).toBe(1)
    expect(insert.run(key).changes).toBe(0)
  })

  it('rejects different bytes with the same key, including concurrent requests', async () => {
    const importKey = randomUUID()
    const png = await image()
    const jpeg = await image('jpeg')
    const results = await Promise.all([
      saveUpload('one.png', png, 'person', { importKey }),
      saveUpload('two.jpg', jpeg, 'scene', { importKey }),
    ])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(rows()).toHaveLength(1)
    expect(disk.files.size).toBe(1)
    expect((await saveUpload('changed.png', Buffer.from('changed'), null, { importKey })).ok).toBe(false)
    expect(rows()).toHaveLength(1)
  })

  it('preserves distinct user intent with different keys and normal three-argument calls', async () => {
    const bytes = await image()
    const keys = [randomUUID(), randomUUID()]
    const attempts = [
      () => saveUpload('same.png', bytes, 'person', { importKey: keys[0] }),
      () => saveUpload('same.png', bytes, 'scene', { importKey: keys[1] }),
      () => saveUpload('same.png', bytes, null), () => saveUpload('same.png', bytes),
    ]
    const results = await Promise.all(attempts.map((attempt) => attempt()))
    // Excess concurrent decodes defer safely; retry the same intent once the admitted work settles.
    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      if (!result.ok) {
        expect(result.error).toContain('이미지 처리 중')
        results[i] = await attempts[i]()
      }
    }
    expect(results.every((result) => result.ok)).toBe(true)
    expect(rows()).toHaveLength(4)
    expect(new Set(rows().map((row) => row.path)).size).toBe(4)
    // 같은 이름은 덮어쓰지 않고 -2, -3 을 붙인다
    expect(rows().map((row) => path.basename(row.path)).sort()).toEqual(['same-2.png', 'same-3.png', 'same-4.png', 'same.png'])
  })

  it('preserves the non-browser size policy for existing three-argument callers', async () => {
    const png = await image()
    const bytes = Buffer.concat([png, Buffer.alloc(MAX + 1 - png.length)])
    expect((await saveUpload('large.png', bytes, 'scene', { importKey: randomUUID() })).ok).toBe(false)
    const result = await saveUpload('large.png', bytes, 'scene')
    expect(result.ok).toBe(true)
    if (result.ok) expect(disk.files.get(result.asset.path)?.equals(bytes)).toBe(true)
  })

  it('never changes profile, flags, reservations, source or immutable variant on keyed reuse', async () => {
    const bytes = await image()
    const importKey = randomUUID()
    await saveUpload('profile.png', bytes, 'person', { importKey })
    const original = rows()[0]
    const post = Number(db.prepare("INSERT INTO posts(type,status,text) VALUES ('post','approved','caption')").run().lastInsertRowid)
    const variant = Number(db.prepare('INSERT INTO media_variants(asset_id,source_sha256,sha256,path) VALUES (?,?,?,?)')
      .run(original.id, original.source_sha256, hash(Buffer.from('variant')), '/synthetic/variant.png').lastInsertRowid)
    db.prepare(`UPDATE media_assets SET status='reserved', used_by_post_id=?, active_variant_id=?, screen_state='blocked',
      screen_flags='["human"]', category='profile', note='human note', deleted_at='archived' WHERE id=?`).run(post, variant, original.id)
    const before = rows()
    const variants = db.prepare('SELECT * FROM media_variants').all()
    expect(await saveUpload('profile.png', bytes, 'person', { importKey })).toMatchObject({ ok: true, reused: true, asset: before[0] })
    expect(rows()).toEqual(before)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(variants)
    expect(disk.open).toHaveBeenCalledTimes(1)
    // 처음 올릴 때의 임시 사본만 지운다
    expect(disk.unlink).toHaveBeenCalledTimes(1)
  })

  it.each(['recheck', 'restore'])('keeps immutable request identity after %s changes the source hash', async (operation) => {
    const bytes = await image()
    const importKey = randomUUID()
    await saveUpload('photo.png', bytes, 'scene', { importKey })
    const original = rows()[0]
    const replacement = Buffer.concat([bytes, Buffer.from('different source')])
    if (operation === 'restore') expect((await trashAsset(original.id)).ok).toBe(true)
    disk.files.set(original.path, replacement)
    expect((await (operation === 'restore' ? restoreAsset(original.id) : recheck(original.id))).ok).toBe(true)
    const current = rows()[0]
    expect(current.source_sha256).toBe(hash(replacement))
    expect(current.import_fingerprint).toBe(original.import_fingerprint)
    expect(await saveUpload('photo.png', bytes, 'scene', { importKey })).toMatchObject({ ok: true, reused: true, asset: current })
    expect((await saveUpload('photo.png', replacement, 'scene', { importKey })).ok).toBe(false)
    expect(rows()).toEqual([current])
    expect(disk.files.get(original.path)?.equals(replacement)).toBe(true)
  })

  it.each(['filename', 'subject'])('rejects a changed %s for an existing key, including the concurrent winner', async (field) => {
    const bytes = await image()
    const importKey = randomUUID()
    const results = await Promise.all([
      saveUpload('original.png', bytes, 'scene', { importKey }),
      saveUpload(field === 'filename' ? 'renamed.png' : 'original.png', bytes, field === 'subject' ? 'person' : 'scene', { importKey }),
    ])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(rows()).toHaveLength(1)
    expect(disk.files.size).toBe(1)
    const winner = rows()[0]
    const filename = field === 'filename' ? (winner.filename === 'original.png' ? 'renamed.png' : 'original.png') : winner.filename
    const subject = field === 'subject' ? (winner.subject === 'scene' ? 'person' : 'scene') : winner.subject
    expect((await saveUpload(filename, bytes, subject, { importKey })).ok).toBe(false)
    expect(rows()).toEqual([winner])
  })

  it('compares the receipt rather than mutable filename and classification', async () => {
    const bytes = await image()
    const importKey = randomUUID()
    await saveUpload('original.png', bytes, 'scene', { importKey })
    db.prepare("UPDATE media_assets SET filename='renamed.png', subject='person'").run()
    const current = rows()[0]
    expect(await saveUpload('original.png', bytes, 'scene', { importKey })).toMatchObject({ ok: true, reused: true, asset: current })
    expect((await saveUpload('renamed.png', bytes, 'person', { importKey })).ok).toBe(false)
    expect(rows()).toEqual([current])
  })

  it('fails closed on a legacy key with no immutable receipt without backfilling it', async () => {
    const bytes = await image()
    const importKey = randomUUID()
    await saveUpload('photo.png', bytes, 'scene', { importKey })
    db.prepare('UPDATE media_assets SET import_fingerprint=NULL').run()
    const current = rows()[0]
    expect(await saveUpload('photo.png', bytes, 'scene', { importKey })).toMatchObject({ ok: false, error: expect.stringContaining('미디어 목록과 삭제함') })
    expect(rows()).toEqual([current])
    expect(disk.open).toHaveBeenCalledTimes(1)
  })

  it('rejects changed disk bytes after full decoding, before recording the original hash', async () => {
    const bytes = await image()
    disk.readFile.mockImplementationOnce(async (p: string) => {
      const original = Buffer.from(disk.files.get(p)!)
      disk.files.set(p, Buffer.concat([original, Buffer.from('changed while decoding')]))
      return original
    })
    expect(await saveUpload('photo.png', bytes, 'scene', { importKey: randomUUID() }))
      .toMatchObject({ ok: false, error: expect.stringContaining('파일이 변경') })
    expect(disk.digest).toHaveBeenCalledTimes(1)
    expect(rows()).toEqual([])
    expect(disk.files.size).toBe(0)
    expect(disk.unlink).toHaveBeenCalledTimes(1)
  })

  it.each(['registered', 'unregistered', 'concurrent-winner'])('preserves a %s outcome when cleanup ownership cannot be queried', async (outcome) => {
    const bytes = await image()
    const prepare = db.prepare.bind(db)
    const query = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (sql === 'SELECT id FROM media_assets WHERE path=?') throw new Error('Synthetic reference query failure')
      return prepare(sql)
    })
    try {
      const importKey = randomUUID()
      const first = saveUpload('photo.png', outcome === 'unregistered' ? Buffer.from('invalid') : bytes, 'scene', { importKey })
      if (outcome === 'concurrent-winner') {
        const results = await Promise.all([first, saveUpload('photo.png', bytes, 'scene', { importKey })])
        expect(results.every((result) => result.ok)).toBe(true)
        expect(results.filter((result) => result.ok && result.reused)).toHaveLength(1)
        // inbox 사진 + 지울지 확인하지 못한 진 쪽 사본
        expect(disk.files.size).toBe(2)
      } else {
        expect((await first).ok).toBe(outcome === 'registered')
        expect(disk.files.size).toBe(1)
      }
      expect(rows()).toHaveLength(outcome === 'unregistered' ? 0 : 1)
      // 등록된 쪽은 inbox 로 link 한 뒤 임시 사본을 지운다
      expect(disk.unlink).toHaveBeenCalledTimes(outcome === 'unregistered' ? 0 : 1)
      if (outcome === 'registered') expect(query.mock.calls.some(([sql]) => sql === 'SELECT id FROM media_assets WHERE path=?')).toBe(false)
    } finally { query.mockRestore() }
  })

  it.each(['garbage', 'truncated', 'format', 'unsupported-format', 'database', 'partial-write'])('cleans only its unregistered new copy after %s failure', async (failure) => {
    const source = path.join(INBOX_DIR, 'user-original.png')
    disk.files.set(source, Buffer.from('untouched original'))
    let bytes = await image()
    let name = 'upload.png'
    if (failure === 'garbage') bytes = Buffer.from('invalid')
    if (failure === 'truncated') { bytes = (await image('jpeg')).subarray(0, -80); name = 'upload.jpg' }
    if (failure === 'format') name = 'wrong.jpg'
    if (failure === 'unsupported-format') bytes = await image('webp')
    if (failure === 'database') db.exec("CREATE TRIGGER fail_upload BEFORE INSERT ON media_assets BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
    if (failure === 'partial-write') disk.write.mockImplementationOnce(async (p: string) => {
      disk.files.set(p, Buffer.from('partial'))
      throw new Error('disk full')
    })
    expect((await saveUpload(name, bytes)).ok).toBe(false)
    expect([...disk.files.entries()]).toEqual([[source, Buffer.from('untouched original')]])
    expect(rows()).toEqual([])
    expect(disk.close).toHaveBeenCalledTimes(1)
    expect(disk.unlink).toHaveBeenCalledTimes(1)
  })

  it('never deletes a file when exclusive creation fails', async () => {
    disk.open.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'EEXIST' }))
    expect((await saveUpload('photo.png', await image())).ok).toBe(false)
    expect(disk.unlink).not.toHaveBeenCalled()
    expect(disk.write).not.toHaveBeenCalled()
  })

  it('does not delete or mutate a newly registered copy even after validation fails', async () => {
    disk.readFile.mockImplementationOnce(async (p: string) => {
      db.prepare("INSERT INTO media_assets(filename,path,kind,subject,screen_flags) VALUES ('registered',?,'image','person','human')").run(p)
      throw new Error('decode failure after registration')
    })
    expect((await saveUpload('photo.png', await image())).ok).toBe(false)
    expect(rows()[0]).toMatchObject({ filename: 'registered', subject: 'person', screen_flags: 'human' })
    expect(disk.files.has(rows()[0].path)).toBe(true)
    expect(disk.unlink).not.toHaveBeenCalled()
  })

  it('keeps in-flight browser copies invisible to the inbox scanner', async () => {
    const read = disk.readFile.getMockImplementation()!
    disk.readFile.mockImplementationOnce(async (p: string) => {
      expect(path.dirname(p)).toBe(UPLOAD_DIR)
      expect((await scanInbox()).added).toBe(0)
      expect(rows()).toEqual([])
      return read(p)
    })
    expect((await saveUpload('photo.png', await image())).ok).toBe(true)
    expect(rows()).toHaveLength(1)
    expect(disk.readdir).not.toHaveBeenCalledWith(UPLOAD_DIR)
  })
})

// 2026-12-13 사용자: 사진은 변형·AI 분류·검사 없이 올린 그대로 쓴다 — 메타데이터만 지운 사본을 바로 만든다
describe('posting copies right after a photo comes in', () => {
  it('uploads every photo as a no-person photo with screening skipped and makes its copy at once', async () => {
    const result = await uploadMedia(null, request([new File([await image()], 'photo.png')], undefined, 'person'))
    expect(result.ok).toBe(true)
    expect(rows()[0]).toMatchObject({ subject: 'scene', screen_state: 'skipped', status: 'inbox' })
    expect(copies.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: rows()[0].id, subject: 'scene', status: 'inbox' }))
  })

  it('keeps the upload when the copy cannot be made, and makes no copy for a video', async () => {
    copies.apply.mockResolvedValueOnce({ status: 'failed', reason: 'synthetic' })
    expect((await saveUpload('photo.png', await image(), undefined, { importKey: randomUUID() })).ok).toBe(true)
    expect(rows()).toHaveLength(1)
    copies.apply.mockClear()
    expect((await saveUpload('clip.mp4', Buffer.from('synthetic video'), undefined, { importKey: randomUUID() })).ok).toBe(true)
    expect(copies.apply).not.toHaveBeenCalled()
  })

  it('registers folder photos the same way and retries missing copies of older photos too', async () => {
    const file = path.join(INBOX_DIR, 'scan.png')
    disk.files.set(file, await image())
    db.prepare(`INSERT INTO media_assets(filename,path,kind,status,subject,screen_state,created_at)
      VALUES ('old.png','/synthetic/old.png','image','inbox','scene','passed','2026-12-01T00:00:00Z'),
             ('late.png','/synthetic/late.png','image','inbox','scene','skipped','2026-12-14T00:00:00Z')`).run()
    // 진짜 사본처럼 변형본 자리에 등록한다 — 등록된 사진은 다시 만들지 않아야 한다
    copies.apply.mockImplementation(async (asset: MediaAssetRow) => {
      const v = db.prepare(`INSERT INTO media_variants(asset_id,source_sha256,sha256,path,created_at,guide)
        VALUES (?,?,?,?,?,?)`).run(asset.id, 'a'.repeat(64), 'b'.repeat(64), `/synthetic/copy-${asset.id}.jpg`, '2026-12-14T00:00:00Z', 'copy')
      db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(v.lastInsertRowid, asset.id)
      return { status: 'created', path: `/synthetic/copy-${asset.id}.jpg` }
    })
    expect((await scanInbox()).added).toBe(1)
    const scanned = rows().find((r) => r.path === file)!
    expect(scanned).toMatchObject({ subject: 'scene', screen_state: 'skipped' })
    const tried = copies.apply.mock.calls.map(([a]) => (a as MediaAssetRow).filename)
    // 새로 들어온 사진과 사본이 없는 사진 — 올린 날짜와 상관없이 (2026-12-13 사용자: 남은 사진도 쓴다)
    expect(tried).toEqual(['scan.png', 'old.png', 'late.png'])
    copies.apply.mockClear()
    await scanInbox()
    expect(copies.apply).not.toHaveBeenCalled()
  })
})

type Element = React.ReactElement<Record<string, unknown>>
function formElements(): Element[] {
  hooks.cursor = 0
  const elements: Element[] = []
  const walk = (node: React.ReactNode) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!React.isValidElement<Record<string, unknown>>(node)) return
    elements.push(node)
    walk(node.props.children as React.ReactNode)
  }
  walk(UploadForm())
  return elements
}

function choose(files: File[]) {
  const input = formElements().find((element) => element.props.type === 'file')!
  ;(input.props.onChange as (event: unknown) => void)({ target: { files, value: 'synthetic input' } })
}

function submit() {
  const form = formElements().find((element) => element.type === 'form')!
  expect(form.props.action).toBeUndefined()
  const preventDefault = vi.fn()
  ;(form.props.onSubmit as (event: unknown) => void)({ preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
}

describe('controlled upload form handlers', () => {
  it('keeps the scan button separate and shows only the latest upload result', async () => {
    const send = vi.spyOn(actions, 'uploadMedia').mockResolvedValue({ ok: true, message: 'new upload result', files: [
      { index: 0, name: 'photo.png', ok: true, message: 'saved', assetId: 1 },
    ] })
    try {
      // 스캔은 진행을 직접 보여 주는 ScanButton 이 맡는다
      expect(formElements().some((element) => element.type === ScanButton)).toBe(true)
      choose([new File(['synthetic'], 'photo.png')])
      expect(formElements().find((element) => element.props.role === 'status')).toBeUndefined()
      submit()
      expect(formElements().find((element) => element.props.role === 'status')).toBeUndefined()
      await Promise.all(hooks.pending)
      expect(formElements().find((element) => element.props.role === 'status')?.props.children).toBe('new upload result')
    } finally { send.mockRestore() }
  })

  it('retains failed files and keys after partial and thrown-network outcomes, removing only confirmed indices, without a subject', async () => {
    const send = vi.spyOn(actions, 'uploadMedia')
    const first = new File(['one'], 'same.png')
    const failed = new File(['two'], 'same.png')
    try {
      choose([first, failed])
      expect(formElements().some((element) => element.props.type === 'radio')).toBe(false)
      send.mockResolvedValueOnce({ ok: false, message: 'partial', files: [
        { index: 0, name: 'same.png', ok: true, message: 'saved', assetId: 1 },
        { index: 1, name: 'same.png', ok: false, message: 'failed' },
      ] })
      submit()
      const firstData = send.mock.calls[0][1]
      const originalKeys = JSON.parse(firstData.get('upload_keys') as string)
      expect(firstData.getAll('files')).toEqual([first, failed])
      expect(firstData.get('subject')).toBeNull()
      const pending = formElements()
      expect(pending.find((element) => element.props.type === 'file')?.props.disabled).toBe(true)
      expect(pending.filter((element) => element.props.type === 'button').every((element) => element.props.disabled)).toBe(true)
      await Promise.all(hooks.pending)

      send.mockRejectedValueOnce(new Error('Lost network response'))
      submit()
      await Promise.all(hooks.pending)
      const retryData = send.mock.calls[1][1]
      expect(retryData.getAll('files')).toEqual([failed])
      expect(JSON.parse(retryData.get('upload_keys') as string)).toEqual([originalKeys[1]])
      expect(retryData.get('subject')).toBeNull()

      send.mockResolvedValueOnce({ ok: true, message: 'saved', files: [{ index: 0, name: 'same.png', ok: true, message: 'saved', assetId: 2 }] })
      submit()
      await Promise.all(hooks.pending)
      const finalData = send.mock.calls[2][1]
      expect(finalData.getAll('files')).toEqual([failed])
      expect(finalData.get('upload_keys')).toBe(retryData.get('upload_keys'))
      expect(formElements().find((element) => element.props.type === 'submit')?.props.disabled).toBe(true)
    } finally { send.mockRestore() }
  })

  it('rejects mixed oversize selections locally without losing the valid selection', () => {
    const send = vi.spyOn(actions, 'uploadMedia')
    try {
      const files = [new File(['small'], 'small.png'), new File(['big'], 'big.mov')]
      Object.defineProperty(files[1], 'size', { value: MAX + 1 })
      choose(files)
      submit()
      expect(send).not.toHaveBeenCalled()
      expect(formElements().filter((element) => element.props['aria-label'])).toHaveLength(2)
    } finally { send.mockRestore() }
  })
})
