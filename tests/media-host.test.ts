import { createHash } from 'node:crypto'
import path from 'node:path'
import { Readable } from 'node:stream'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { getPublicUrl, hostMediaRows, mediaPreviewUrl, signMediaPath, verifyMediaSignature } from '../src/lib/clients/media-host'
import { uploadAndSign } from '../src/lib/clients/r2'
import { GET } from '../src/app/api/media/serve/route'
import { MediaIntegrityError } from '@/lib/services/media-integrity'
import type { PostMediaRow } from '@/lib/services/queue'

const fake = vi.hoisted(() => ({
  files: new Map<string, Buffer>(), links: new Map<string, string>(),
  readFile: vi.fn(), realpath: vi.fn(), stat: vi.fn(), open: vi.fn(), stream: vi.fn(),
  verify: vi.fn(), rows: vi.fn(), send: vi.fn(), sign: vi.fn(), sharp: vi.fn(),
  host: 'r2',
}))
vi.mock('node:fs/promises', () => ({ default: fake }))
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  createReadStream: (file: string) => fake.stream(file),
}))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class { send = fake.send },
  PutObjectCommand: class { kind = 'put'; constructor(readonly input: unknown) {} },
  GetObjectCommand: class { kind = 'get'; constructor(readonly input: unknown) {} },
  DeleteObjectCommand: class { kind = 'delete'; constructor(readonly input: unknown) {} },
}))
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: fake.sign }))
vi.mock('sharp', () => ({ default: fake.sharp }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))
vi.mock('@/lib/settings', () => ({ getSetting: () => 'synthetic-secret', setSetting: vi.fn() }))
vi.mock('@/lib/env', () => ({
  mediaHost: () => fake.host,
  publicBaseUrl: () => 'https://tunnel.example.invalid',
  requireEnv: () => 'synthetic-r2-value',
}))
// Focused boundary tests: registration/reservation verification belongs to media-integrity.test.ts.
vi.mock('@/lib/services/media-integrity', () => ({
  verifyPostMedia: fake.verify,
  MediaIntegrityError: class extends Error { name = 'MediaIntegrityError' },
}))
vi.mock('@/lib/services/queue', () => ({ getPostMedia: fake.rows }))
vi.mock('@/lib/clients/r2', () => import('../src/lib/clients/r2'))
vi.mock('@/lib/clients/media-host', () => import('../src/lib/clients/media-host'))
vi.mock('@/lib/media/paths', () => import('../src/lib/media/paths'))
vi.mock('@/lib/media/file-hash', () => import('../src/lib/media/file-hash'))

const source = path.join(process.cwd(), 'media', 'ready', 'original.jpg')
const final = path.join(process.cwd(), 'media', 'generated', 'final.jpg')
const reviewed = Buffer.from('synthetic reviewed image')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const digest = hash(reviewed)
const row = (changes: Partial<PostMediaRow> = {}): PostMediaRow => ({
  id: 1, post_id: 7, kind: 'image', local_path: source, generated_path: final,
  asset_id: 1, variant_id: 2, source_sha256: hash(Buffer.from('original')),
  media_sha256: digest, r2_key: null, r2_url: null, alt_text: 'Reviewed image', position: 0,
  ...changes,
})
const request = (file = final, expected: string | undefined = digest, width?: number) =>
  new Request(`https://app.example.invalid${mediaPreviewUrl(file, width, expected)}`)

beforeEach(() => {
  fake.files.clear()
  fake.links.clear()
  fake.files.set(final, Buffer.from(reviewed))
  fake.files.set(source, Buffer.from('original'))
  fake.host = 'r2'
  for (const key of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) {
    vi.stubEnv(key, 'synthetic')
  }
  fake.verify.mockReset().mockResolvedValue(undefined)
  fake.rows.mockReset().mockImplementation(() => [row()])
  fake.send.mockReset().mockResolvedValue({})
  fake.sign.mockReset().mockResolvedValue('https://r2.example.invalid/signed')
  fake.readFile.mockReset().mockImplementation(async (file: string) => {
    const bytes = fake.files.get(file)
    if (!bytes) throw new Error('Synthetic missing file')
    return Buffer.from(bytes)
  })
  fake.realpath.mockReset().mockImplementation(async (file: string) => {
    if (!fake.files.has(file) && !fake.links.has(file)) throw new Error('Synthetic missing file')
    return fake.links.get(file) ?? file
  })
  fake.stat.mockReset().mockImplementation(async (file: string) => {
    const bytes = fake.files.get(file)
    if (!bytes) throw new Error('Synthetic missing file')
    return { isFile: () => true, size: bytes.length }
  })
  fake.stream.mockReset().mockImplementation((file: string) => {
    const bytes = fake.files.get(file)
    if (!bytes) throw new Error('Synthetic missing file')
    return Readable.from([Buffer.from(bytes)])
  })
  fake.open.mockReset().mockImplementation(async (file: string) => ({
    read: async (buf: Buffer, offset: number, length: number, position: number) => {
      fake.files.get(file)!.copy(buf, offset, position, position + length)
    },
    close: vi.fn(),
  }))
  fake.sharp.mockReset().mockImplementation((bytes: Buffer) => {
    expect(Buffer.isBuffer(bytes)).toBe(true)
    const pipeline = {
      rotate: () => pipeline, resize: () => pipeline, jpeg: () => pipeline,
      toBuffer: async () => Buffer.concat([Buffer.from('thumbnail:'), bytes]),
    }
    return pipeline
  })
})
afterEach(() => vi.unstubAllEnvs())

describe('snapshot-bound hosting and R2 uploads', () => {
  it('verifies the post before reading or uploading, and uploads only the final variant', async () => {
    fake.verify.mockImplementation(async (id: number) => {
      expect(id).toBe(7)
      expect(fake.readFile).not.toHaveBeenCalled()
      expect(fake.send).not.toHaveBeenCalled()
    })
    const hosted = await hostMediaRows(7, [row()])
    expect(fake.verify).toHaveBeenCalledOnce()
    expect(fake.rows).toHaveBeenCalledWith(7)
    expect(fake.readFile).toHaveBeenCalledExactlyOnceWith(final)
    expect(fake.send.mock.calls[0][0]).toMatchObject({ kind: 'put', input: { Body: reviewed } })
    expect(hosted.urls[0]).toMatchObject({ kind: 'image', altText: 'Reviewed image' })
    await hosted.cleanup()
    expect(fake.send.mock.calls[1][0]).toMatchObject({ kind: 'delete', input: { Key: hosted.keys[0] } })
  })

  it('propagates failed registration verification without hosting', async () => {
    fake.verify.mockRejectedValue(new MediaIntegrityError('Unregistered variant'))
    await expect(hostMediaRows(7, [row()])).rejects.toThrow(MediaIntegrityError)
    expect(fake.readFile).not.toHaveBeenCalled()
  })

  it('rejects stale supplied rows even if current post verification passes', async () => {
    await expect(hostMediaRows(7, [row({ alt_text: 'stale' })])).rejects.toThrow('attachments changed')
    expect(fake.send).not.toHaveBeenCalled()
  })

  it('compares bindings after the verification await and snapshots caller-owned rows', async () => {
    const supplied = [row()]
    fake.verify.mockImplementation(async () => {
      supplied[0].media_sha256 = hash(Buffer.from('replacement'))
      fake.rows.mockReturnValue(supplied)
    })
    await expect(hostMediaRows(7, supplied)).rejects.toThrow('attachments changed')
    expect(fake.send).not.toHaveBeenCalled()
  })

  it.each([{ generated_path: null }, { variant_id: null }, { media_sha256: null }])(
    'denies original-image fallback with incomplete binding %o', async (changes) => {
      fake.rows.mockReturnValue([row(changes)])
      await expect(hostMediaRows(7, [row(changes)])).rejects.toThrow(MediaIntegrityError)
      expect(fake.readFile).not.toHaveBeenCalled()
      expect(fake.send).not.toHaveBeenCalled()
    },
  )

  it('allows a verified original video and binds its upload bytes', async () => {
    const video = source.replace('.jpg', '.mp4')
    fake.files.set(video, reviewed)
    const videoRow = row({ kind: 'video', local_path: video, generated_path: null,
      variant_id: null, source_sha256: digest })
    fake.rows.mockReturnValue([videoRow])
    expect((await hostMediaRows(7, [videoRow])).urls[0].kind).toBe('video')
    expect(fake.readFile).toHaveBeenCalledExactlyOnceWith(video)
  })

  it('rejects bytes changed after verification before constructing/sending an upload', async () => {
    fake.verify.mockImplementation(async () => { fake.files.set(final, Buffer.from('changed')) })
    await expect(hostMediaRows(7, [row()])).rejects.toThrow(MediaIntegrityError)
    expect(fake.send).not.toHaveBeenCalled()
    expect(fake.sign).not.toHaveBeenCalled()
  })

  it('sends exactly the checked buffer even when the file changes after its read', async () => {
    fake.readFile.mockImplementationOnce(async () => {
      fake.files.set(final, Buffer.from('changed after read'))
      return reviewed
    })
    await uploadAndSign(final, 'own-key', digest)
    expect(fake.send.mock.calls[0][0].input.Body).toBe(reviewed)
    expect(fake.readFile).toHaveBeenCalledTimes(1)
  })

  it('cleans earlier uploads when a later attachment hash fails', async () => {
    const second = row({ id: 2, position: 1, media_sha256: hash(Buffer.from('different')) })
    fake.rows.mockReturnValue([row(), second])
    await expect(hostMediaRows(7, [row(), second])).rejects.toThrow(MediaIntegrityError)
    expect(fake.send.mock.calls.map(([command]) => command.kind)).toEqual(['put', 'delete'])
    expect(fake.send.mock.calls[1][0].input.Key).toBe(fake.send.mock.calls[0][0].input.Key)
  })

  it('cleans its own successful Put on signing failure, preserving the error if cleanup fails', async () => {
    fake.sign.mockRejectedValue(new Error('Synthetic signing failure'))
    fake.send.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Synthetic cleanup failure'))
    await expect(uploadAndSign(final, 'own-key', digest)).rejects.toThrow('Synthetic signing failure')
    expect(fake.send.mock.calls.map(([command]) => [command.kind, command.input.Key]))
      .toEqual([['put', 'own-key'], ['delete', 'own-key']])
  })

  it('does not delete an object when Put fails', async () => {
    fake.send.mockRejectedValue(new Error('Synthetic upload failure'))
    await expect(uploadAndSign(final, 'own-key', digest)).rejects.toThrow('Synthetic upload failure')
    expect(fake.send).toHaveBeenCalledTimes(1)
    expect(fake.sign).not.toHaveBeenCalled()
  })
})

describe('hash-bound tunnel signatures and serving', () => {
  it('includes the required snapshot hash in hosted tunnel URLs', async () => {
    fake.host = 'tunnel'
    const hosted = await getPublicUrl(final, 'post-7', digest)
    const url = new URL(hosted.url)
    expect(url.searchParams.get('h')).toBe(digest)
    expect((await GET(new Request(url))).status).toBe(200)
    expect(fake.send).not.toHaveBeenCalled()
  })

  it.each(['replace', 'remove', 'path', 'expiry'])('rejects signature tampering: %s', async (change) => {
    const url = new URL(request().url)
    if (change === 'replace') url.searchParams.set('h', hash(Buffer.from('other')))
    if (change === 'remove') url.searchParams.delete('h')
    if (change === 'path') url.searchParams.set('p', path.relative(process.cwd(), source))
    if (change === 'expiry') url.searchParams.set('e', String(Number(url.searchParams.get('e')) + 1))
    expect((await GET(new Request(url))).status).toBe(403)
    expect(fake.readFile).not.toHaveBeenCalled()
  })

  it.each(['g'.repeat(32), '\u00e9'.repeat(32), 'a'.repeat(31), 'a'.repeat(33)])(
    'rejects malformed signature safely: %s', (signature) => {
      expect(verifyMediaSignature('media/final.jpg', 200, signature, 100, digest)).not.toBeNull()
    },
  )

  it('supports unbound previews and rejects expired signatures', async () => {
    const url = mediaPreviewUrl(final, 100)!
    expect(new URL(url, 'https://app.example.invalid').searchParams.has('h')).toBe(false)
    expect((await GET(new Request(`https://app.example.invalid${url}`))).status).toBe(200)
    expect(verifyMediaSignature('media/a.jpg', 100, signMediaPath('media/a.jpg', 100), 100)).not.toBeNull()
  })

  it('keeps preview URLs stable within an hour so re-renders hit the browser cache', () => {
    const expiry = (url: string) => Number(new URL(url, 'https://app.example.invalid').searchParams.get('e'))
    try {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-01-15T03:00:01Z'))
      const first = mediaPreviewUrl(final, 100, digest)!
      vi.setSystemTime(new Date('2026-01-15T03:59:59Z'))
      expect(mediaPreviewUrl(final, 100, digest)).toBe(first)
      expect(expiry(first) - Date.now() / 1000).toBeGreaterThanOrEqual(12 * 3600)
      vi.setSystemTime(new Date('2026-01-15T04:00:01Z'))
      expect(mediaPreviewUrl(final, 100, digest)).not.toBe(first)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([undefined, 100])('returns HTTP 409, not a wrong image, with width %s', async (width) => {
    fake.files.set(final, Buffer.from('replacement image'))
    const response = await GET(request(final, digest, width))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Media bytes changed.' })
    expect(fake.sharp).not.toHaveBeenCalled()
    expect(fake.readFile).toHaveBeenCalledTimes(1)
  })

  it('resizes the same checked buffer without rereading a replaced path', async () => {
    fake.readFile.mockImplementationOnce(async () => {
      fake.files.set(final, Buffer.from('replacement after read'))
      return reviewed
    })
    const response = await GET(request(final, digest, 101))
    expect(response.status).toBe(200)
    expect(fake.sharp).toHaveBeenCalledExactlyOnceWith(reviewed)
    expect(fake.sharp.mock.calls[0][0]).toBe(reviewed)
    expect(await response.text()).toBe(`thumbnail:${reviewed.toString()}`)
    expect(fake.readFile).toHaveBeenCalledTimes(1)
  })

  it('reuses thumbnail conversion across URL expiry buckets but still checks bytes and signatures on every request', async () => {
    const first = request(final, digest, 173)
    const response = await GET(first)
    expect(response.status).toBe(200)
    vi.setSystemTime(Date.now() + 3600_000)
    const next = request(final, digest, 173)
    expect(next.url).not.toBe(first.url)
    expect(await (await GET(next)).text()).toBe(await response.text())
    expect(fake.sharp).toHaveBeenCalledTimes(1)
    expect(fake.readFile).toHaveBeenCalledTimes(2)

    fake.files.set(final, Buffer.from('changed despite cached thumbnail'))
    expect((await GET(next)).status).toBe(409)
    const tampered = new URL(next.url)
    tampered.searchParams.set('s', 'a'.repeat(32))
    expect((await GET(new Request(tampered))).status).toBe(403)
    expect(fake.sharp).toHaveBeenCalledTimes(1)
  })

  it('does not guess an archived basename when the signed file is missing', async () => {
    fake.files.delete(source)
    fake.files.set(path.join(process.cwd(), 'media', 'used', path.basename(source)), reviewed)
    expect((await GET(request(source))).status).toBe(404)
    expect(fake.readFile).not.toHaveBeenCalled()
    expect(fake.realpath).toHaveBeenCalledExactlyOnceWith(source)
  })

  it('rejects symlinks escaping media before reading', async () => {
    fake.links.set(final, '/synthetic/outside.jpg')
    expect((await GET(request())).status).toBe(403)
    expect(fake.readFile).not.toHaveBeenCalled()
    expect(fake.stat).not.toHaveBeenCalled()
  })

  it('checks video digest before range serving and rejects changed video', async () => {
    const video = final.replace('.jpg', '.mp4')
    fake.files.set(video, reviewed)
    const req = new Request(request(video).url, { headers: { range: 'bytes=0-3' } })
    const response = await GET(req)
    expect(response.status).toBe(206)
    expect(await response.text()).toBe(reviewed.subarray(0, 4).toString())
    expect(fake.stream).toHaveBeenCalledExactlyOnceWith(video)
    expect(fake.stream.mock.invocationCallOrder[0]).toBeLessThan(fake.open.mock.invocationCallOrder[0])
    fake.open.mockClear()
    fake.files.set(video, Buffer.from('changed video'))
    expect((await GET(req)).status).toBe(409)
    expect(fake.open).not.toHaveBeenCalled()
  })
})
