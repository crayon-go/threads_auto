import { createHash } from 'node:crypto'
import path from 'node:path'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp, { type SharpOptions } from 'sharp'
import { fileDigest } from '../src/lib/media/file-hash'
import { captureAssetSnapshot, MediaIntegrityError, verifyMediaSnapshot, verifyPostMedia } from '../src/lib/services/media-integrity'
import { db } from './setup'

const files = vi.hoisted(() => ({
  bytes: new Map<string, Buffer>(), links: new Map<string, string>(), sizes: new Map<string, number>(),
  onRead: vi.fn(), onDecode: vi.fn(), beforeDecodeRead: vi.fn(),
}))
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  createReadStream: (p: string) => {
    files.onRead(p)
    const bytes = files.bytes.get(p)
    if (!bytes) throw new Error('Synthetic missing file')
    return Readable.from([bytes.subarray(0, 3), bytes.subarray(3)])
  },
}))
vi.mock('node:fs/promises', () => ({ default: {
  readFile: async (p: string) => {
    files.beforeDecodeRead(p)
    const bytes = files.bytes.get(p)
    if (!bytes) throw new Error('Synthetic missing file')
    return bytes
  },
  realpath: async (p: string) => files.links.get(p) ?? p,
  stat: async (p: string) => {
    const bytes = files.bytes.get(p)
    if (!bytes) throw new Error('Synthetic missing file')
    return { isFile: () => true, size: files.sizes.get(p) ?? bytes.length }
  },
} }))
vi.mock('sharp', async (original) => {
  const { default: native } = await original<typeof import('sharp')>()
  return { default: (input: string | Buffer | SharpOptions, options?: SharpOptions) => {
    if (typeof input !== 'string') return native(input as Buffer, options)
    const bytes = files.bytes.get(input)
    if (!bytes) throw new Error('Synthetic missing image')
    return native(bytes, options)
  } }
})
vi.mock('../src/lib/media/image-prep', async (original) => {
  const prep = await original<typeof import('../src/lib/media/image-prep')>()
  return { ...prep, readImageInfoWithDigest: async (p: string) => {
    const info = await prep.readImageInfoWithDigest(p)
    files.onDecode(p)
    return info
  } }
})
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

const root = path.join(process.cwd(), 'media', 'synthetic')
const source = path.join(root, 'source.jpg')
const final = path.join(root, 'final.jpg')
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex')
let image: Buffer

beforeEach(async () => {
  files.bytes.clear()
  files.links.clear()
  files.sizes.clear()
  files.onRead.mockReset()
  files.onDecode.mockReset()
  files.beforeDecodeRead.mockReset()
  image = await sharp({ create: { width: 640, height: 480, channels: 3, background: 'red' } }).jpeg().toBuffer()
  files.bytes.set(source, Buffer.from('original source bytes'))
  files.bytes.set(final, image)
  db.prepare(`INSERT INTO media_assets (id, filename, path, kind, screen_state)
    VALUES (1, 'source.jpg', ?, 'image', 'passed')`).run(source)
  db.prepare(`INSERT INTO media_variants (id, asset_id, source_sha256, sha256, path)
    VALUES (1, 1, ?, ?, ?)`).run(hash(files.bytes.get(source)!), hash(image), final)
  db.exec('UPDATE media_assets SET active_variant_id=1 WHERE id=1')
})

async function bind() {
  const s = await captureAssetSnapshot(1)
  db.exec("INSERT INTO posts (id, type, text, media_type, status) VALUES (1, 'post', 'caption', 'IMAGE', 'pending')")
  db.exec("UPDATE media_assets SET status='reserved', used_by_post_id=1 WHERE id=1")
  db.prepare(`INSERT INTO post_media (post_id, kind, local_path, generated_path, asset_id, variant_id, source_sha256, media_sha256)
    VALUES (1, 'image', ?, ?, 1, 1, ?, ?)`).run(source, final, s.sourceHash, s.mediaHash)
  return s
}

describe('streamed media identity', () => {
  it('hashes actual stream chunks with SHA256', async () => {
    files.bytes.set(source, Buffer.from('abc'))
    expect(await fileDigest(source)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('captures only the registered final image and initializes the source hash explicitly', async () => {
    expect(await captureAssetSnapshot(1)).toEqual({ assetId: 1, variantId: 1, sourcePath: source,
      sourceHash: hash(files.bytes.get(source)!), mediaPath: final, mediaHash: hash(image), kind: 'image' })
    expect(db.prepare('SELECT source_sha256 FROM media_assets').get()).toEqual({ source_sha256: hash(files.bytes.get(source)!) })
  })

  it('rejects missing streams without falling back to another path', async () => {
    files.bytes.delete(source)
    await expect(fileDigest(source)).rejects.toThrow('Synthetic missing file')
  })

  it.each([0, 8 * 1024 * 1024 + 1])('rejects final image byte size %s before decoding', async (size) => {
    files.sizes.set(final, size)
    await expect(captureAssetSnapshot(1)).rejects.toThrow('8MB 이하')
  })

  it('does not initialize a hash if the path changes during capture', async () => {
    files.onRead.mockImplementationOnce(() => db.prepare('UPDATE media_assets SET path=?').run(path.join(root, 'other.jpg')))
    await expect(captureAssetSnapshot(1)).rejects.toBeInstanceOf(MediaIntegrityError)
    expect(db.prepare('SELECT source_sha256 FROM media_assets').get()).toEqual({ source_sha256: null })
  })

  it.each(['source', 'final', 'foreign-variant', 'missing-variant', 'outside', 'symlink'])('rejects %s mismatch', async (change) => {
    await captureAssetSnapshot(1)
    if (change === 'source') files.bytes.set(source, Buffer.from('changed source'))
    if (change === 'final') files.bytes.set(final, Buffer.from('changed final'))
    if (change === 'foreign-variant') {
      db.exec("INSERT INTO media_assets (id, filename, path, kind) VALUES (99, 'other.jpg', '/synthetic/other.jpg', 'image')")
      db.exec('UPDATE media_variants SET asset_id=99')
    }
    if (change === 'missing-variant') db.exec('UPDATE media_assets SET active_variant_id=NULL')
    if (change === 'outside') db.exec("UPDATE media_assets SET path='/outside/source.jpg'")
    if (change === 'symlink') files.links.set(final, '/outside/final.jpg')
    await expect(captureAssetSnapshot(1)).rejects.toBeInstanceOf(MediaIntegrityError)
  })

  it.each(['corrupt', 'oversize-width', 'unsupported-format', 'truncated'])('rejects correctly hashed but %s images', async (kind) => {
    let bytes: Buffer = Buffer.from('not an image')
    if (kind === 'oversize-width') bytes = await sharp({ create: { width: 1600, height: 800, channels: 3, background: 'red' } }).jpeg().toBuffer()
    if (kind === 'unsupported-format') bytes = await sharp(image).webp().toBuffer()
    if (kind === 'truncated') bytes = image.subarray(0, image.length - 100)
    files.bytes.set(final, bytes)
    db.prepare('UPDATE media_variants SET sha256=?').run(hash(bytes))
    await expect(captureAssetSnapshot(1)).rejects.toBeInstanceOf(MediaIntegrityError)
  })

  it.each(['source', 'final'])('rejects %s bytes changed during final image decoding without mutating posts', async (changed) => {
    await bind()
    const before = db.prepare('SELECT * FROM posts').get()
    files.onDecode.mockImplementationOnce(() => {
      files.bytes.set(changed === 'source' ? source : final, Buffer.from('changed during decode'))
    })
    await expect(verifyPostMedia(1)).rejects.toThrow('확인 중 원본이나 최종 파일이 변경됐습니다.')
    expect(db.prepare('SELECT * FROM posts').get()).toEqual(before)
  })

  it.each(['active', 'owner'])('rechecks %s after final image decoding', async (changed) => {
    const snapshot = await bind()
    files.onDecode.mockImplementationOnce(() => {
      db.exec(changed === 'active'
        ? 'UPDATE media_assets SET active_variant_id=NULL'
        : 'UPDATE media_assets SET used_by_post_id=NULL')
    })
    await expect(verifyMediaSnapshot(snapshot, 1, true)).rejects.toBeInstanceOf(MediaIntegrityError)
  })

  it.each(['capture', 'snapshot'] as const)('rejects %s when matching pre/post hashes surround decoding different bytes', async (operation) => {
    const snapshot = await bind()
    const corrupt = Buffer.from('corrupt registered bytes')
    const corruptHash = hash(corrupt)
    files.bytes.set(final, corrupt)
    db.prepare('UPDATE media_variants SET sha256=?').run(corruptHash)
    const before = db.prepare('SELECT * FROM posts').all()
    files.beforeDecodeRead.mockClear()
    files.beforeDecodeRead.mockImplementationOnce((p: string) => {
      expect(p).toBe(final)
      files.bytes.set(p, image)
    })
    files.onDecode.mockImplementationOnce((p: string) => { files.bytes.set(p, corrupt) })
    expect(await fileDigest(final)).toBe(corruptHash)
    const result = await Promise.allSettled([operation === 'capture'
      ? captureAssetSnapshot(1)
      : verifyMediaSnapshot({ ...snapshot, mediaHash: corruptHash }, 1, true)])
    expect(files.beforeDecodeRead).toHaveBeenCalledOnce()
    expect(files.onDecode).toHaveBeenLastCalledWith(final)
    expect(await fileDigest(final)).toBe(corruptHash)
    expect(db.prepare('SELECT * FROM posts').all()).toEqual(before)
    expect(result).toEqual([{ status: 'rejected', reason: expect.any(MediaIntegrityError) }])
  })

  it.each([
    ['jpeg', '.png'], ['jpeg', '.webp'], ['png', '.jpg'], ['png', '.jpeg'],
  ])('rejects decoded %s with extension %s even when hashes match', async (format, extension) => {
    const bytes = format === 'png' ? await sharp(image).png().toBuffer() : image
    const wrongPath = path.join(root, `wrong${extension}`)
    files.bytes.set(wrongPath, bytes)
    db.prepare('UPDATE media_variants SET path=?, sha256=?').run(wrongPath, hash(bytes))
    await expect(captureAssetSnapshot(1)).rejects.toThrow('확장자와 실제 형식이 다릅니다.')
  })

  it.each([
    ['jpeg', '.jpg'], ['jpeg', '.JPEG'], ['png', '.PNG'],
  ])('accepts decoded %s with matching extension %s', async (format, extension) => {
    const bytes = format === 'png' ? await sharp(image).png().toBuffer() : image
    const matchingPath = path.join(root, `matching${extension}`)
    files.bytes.set(matchingPath, bytes)
    db.prepare('UPDATE media_variants SET path=?, sha256=?').run(matchingPath, hash(bytes))
    await expect(captureAssetSnapshot(1)).resolves.toMatchObject({ mediaPath: matchingPath, mediaHash: hash(bytes) })
  })

  it('reports unreadable files in Korean without exposing filesystem errors', async () => {
    await bind()
    files.bytes.delete(final)
    await expect(verifyPostMedia(1)).rejects.toThrow('첨부 파일을 읽거나 확인할 수 없습니다.')
    files.bytes.delete(source)
    await expect(captureAssetSnapshot(1)).rejects.toThrow('첨부 파일을 준비할 수 없습니다.')
  })

  it('preserves transient decoder admission errors as busy through snapshot and post verification', async () => {
    const snapshot = await bind()
    db.exec("UPDATE posts SET status='approved'")
    const before = db.prepare('SELECT * FROM posts').get()
    const assets = db.prepare('SELECT * FROM media_assets').all()
    const media = db.prepare('SELECT * FROM post_media').all()
    const message = '이미지 처리 중입니다. 잠시 후 다시 시도해 주세요.'
    files.onDecode.mockImplementation(() => {
      throw Object.assign(new Error(message), { code: 'IMAGE_PREP_BUSY' })
    })
    for (const verify of [() => verifyMediaSnapshot(snapshot, 1), () => verifyPostMedia(1), () => captureAssetSnapshot(1)]) {
      await expect(verify()).rejects.toMatchObject({ name: 'MediaIntegrityError', code: 'busy', message })
    }
    expect(db.prepare('SELECT * FROM posts').get()).toEqual(before)
    expect(db.prepare('SELECT * FROM media_assets').all()).toEqual(assets)
    expect(db.prepare('SELECT * FROM post_media').all()).toEqual(media)
  })

  it('verifies an older chosen variant without mutating post state', async () => {
    await bind()
    db.exec('UPDATE media_assets SET active_variant_id=NULL')
    const before = db.prepare('SELECT * FROM posts').get()
    await verifyPostMedia(1)
    files.bytes.set(final, Buffer.from('tampered'))
    await expect(verifyPostMedia(1)).rejects.toBeInstanceOf(MediaIntegrityError)
    expect(db.prepare('SELECT * FROM posts').get()).toEqual(before)
  })

  it('preserves opt-in read-only verification of released assets before reacquisition', async () => {
    await bind()
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    const before = db.prepare('SELECT * FROM media_assets').get()
    await expect(verifyPostMedia(1)).rejects.toBeInstanceOf(MediaIntegrityError)
    await expect(verifyPostMedia(1, { allowAvailable: true })).resolves.toBeUndefined()
    expect(db.prepare('SELECT * FROM media_assets').get()).toEqual(before)
  })

  it('still rejects a released asset claimed by another post during allowAvailable verification', async () => {
    await bind()
    db.exec("UPDATE media_assets SET status='inbox', used_by_post_id=NULL")
    db.exec("INSERT INTO posts (id, type, text, media_type, status) VALUES (2, 'post', 'other', 'IMAGE', 'pending')")
    files.onDecode.mockImplementationOnce(() => {
      db.exec("UPDATE media_assets SET status='reserved', used_by_post_id=2")
    })
    await expect(verifyPostMedia(1, { allowAvailable: true })).rejects.toBeInstanceOf(MediaIntegrityError)
    expect(db.prepare('SELECT used_by_post_id FROM media_assets').get()).toEqual({ used_by_post_id: 2 })
  })

  it.each(['owner', 'deleted', 'screen', 'row-hash', 'source-path', 'legacy'])('rejects invalid post %s without repairs', async (change) => {
    await bind()
    if (change === 'owner') db.exec('UPDATE media_assets SET used_by_post_id=NULL')
    if (change === 'deleted') db.exec("UPDATE media_assets SET deleted_at='deleted'")
    if (change === 'screen') db.exec("UPDATE media_assets SET screen_state='blocked'")
    if (change === 'row-hash') db.exec("UPDATE post_media SET media_sha256='wrong'")
    if (change === 'source-path') db.exec("UPDATE post_media SET local_path='/outside/source.jpg'")
    if (change === 'legacy') db.exec('UPDATE media_assets SET source_sha256=NULL')
    const before = db.prepare('SELECT * FROM media_assets').get()
    await expect(verifyPostMedia(1)).rejects.toBeInstanceOf(MediaIntegrityError)
    expect(db.prepare('SELECT * FROM media_assets').get()).toEqual(before)
  })

  it('allows an original video with a source hash and size, without image decoding', async () => {
    const video = path.join(root, 'video.mp4')
    files.bytes.set(video, Buffer.from('synthetic video bytes'))
    db.prepare("UPDATE media_assets SET kind='video', path=?, active_variant_id=NULL").run(video)
    expect(await captureAssetSnapshot(1)).toMatchObject({ kind: 'video', variantId: null, mediaPath: video,
      sourceHash: hash(files.bytes.get(video)!), mediaHash: hash(files.bytes.get(video)!) })
    files.sizes.set(video, 1024 * 1024 * 1024 + 1)
    await expect(captureAssetSnapshot(1)).rejects.toThrow('1GB 이하')
  })
})
