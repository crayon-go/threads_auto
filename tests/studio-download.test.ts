import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from '../src/app/api/studio/download/route'
import { signMediaPath } from '../src/lib/clients/media-host'
import { IMAGE_MAX_BYTES } from '../src/lib/media/spec'
import type { StudioImageRow } from '../src/lib/services/studio'

type SyntheticFile = { data: Buffer; ino: number; size?: number; regular?: boolean; mtimeMs?: number }
const fake = vi.hoisted(() => ({
  rows: [] as StudioImageRow[], files: new Map<string, SyntheticFile>(), links: new Map<string, string>(),
  listImages: vi.fn(), realpath: vi.fn(), stat: vi.fn(), open: vi.fn(), read: vi.fn(),
  fstat: vi.fn(), close: vi.fn(), writeFile: vi.fn(), setSetting: vi.fn(),
}))
vi.mock('node:fs/promises', () => ({ default: fake }))
vi.mock('@/lib/services/studio', () => ({
  listImages: fake.listImages, MAX_COUNT: 8, studioDownloadMessage: (id: number) => `studio-job:${id}`,
}))
vi.mock('@/lib/activity-log', () => ({ logWarn: vi.fn(), logInfo: vi.fn() }))
vi.mock('@/lib/media/paths', () => ({ STUDIO_DIR: '/synthetic/media/studio' }))
vi.mock('@/lib/media/spec', () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/zip', () => import('../src/lib/media/zip'))
// Exercise the real shared signing contract without booting Studio, DB, Sharp, or hosting.
vi.mock('@/lib/clients/media-host', () => import('../src/lib/clients/media-host'))
vi.mock('@/lib/settings', () => ({ getSetting: () => 'synthetic-download-secret', setSetting: fake.setSetting }))
vi.mock('@/lib/clients/r2', () => ({}))
vi.mock('@/lib/services/media-integrity', () => ({}))
vi.mock('@/lib/services/queue', () => ({}))

const root = '/synthetic/media/studio'
const png = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')
const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const stats = (file: SyntheticFile) => ({
  dev: 1, ino: file.ino, size: file.size ?? file.data.length,
  mtimeMs: file.mtimeMs ?? 1, ctimeMs: 1, isFile: () => file.regular !== false,
})
function image(id = 1, data = png, changes: Partial<StudioImageRow> = {}) {
  const row: StudioImageRow = {
    id, job_id: 7, path: `${root}/${id}.png`, bytes: data.length, position: id,
    sent_asset_id: null, created_at: '2026-01-01T00:00:00Z', sha256: hash(data), ...changes,
  }
  fake.rows.push(row)
  fake.files.set(row.path, { data: Buffer.from(data), ino: id })
  return row
}
function request(changes: Record<string, string> = {}) {
  const expires = Math.floor(Date.now() / 1000) + 3600
  const params = new URLSearchParams({ job: '7', e: String(expires), s: signMediaPath('studio-job:7', expires), ...changes })
  return new Request(`https://app.example.invalid/api/studio/download?${params}`)
}
async function failure(response: Response, status: number, error: RegExp) {
  expect(response.status).toBe(status)
  expect(response.headers.get('Content-Type')).toContain('application/json')
  expect(response.headers.get('Content-Disposition')).toBeNull()
  expect(await response.json()).toMatchObject({ error: expect.stringMatching(error) })
}
const read = (file: SyntheticFile, buffer: Buffer, offset: number, length: number, position: number) => ({
  bytesRead: file.data.copy(buffer, offset, position, position + length),
})

beforeEach(() => {
  vi.clearAllMocks()
  fake.rows = []
  fake.files.clear()
  fake.links.clear()
  fake.listImages.mockReset().mockImplementation((jobId: number) => fake.rows.filter((row) => row.job_id === jobId))
  fake.realpath.mockReset().mockImplementation(async (file: string) => {
    if (!fake.files.has(file) && !fake.links.has(file)) throw new Error('Synthetic missing file')
    return fake.links.get(file) ?? file
  })
  fake.stat.mockReset().mockImplementation(async (file: string) => {
    const stored = fake.files.get(file)
    if (!stored) throw new Error('Synthetic missing file')
    return stats(stored)
  })
  fake.fstat.mockReset().mockImplementation(async (file: SyntheticFile) => stats(file))
  fake.read.mockReset().mockImplementation(async (...args: Parameters<typeof read>) => read(...args))
  fake.close.mockReset().mockResolvedValue(undefined)
  fake.open.mockReset().mockImplementation(async (name: string, flags: number) => {
    expect(flags).toBe(constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const file = fake.files.get(name)
    if (!file) throw new Error('Synthetic missing file')
    return {
      stat: () => fake.fstat(file), close: fake.close,
      read: (buffer: Buffer, offset: number, length: number, position: number) =>
        fake.read(file, buffer, offset, length, position),
    }
  })
})
afterEach(() => {
  expect(fake.writeFile).not.toHaveBeenCalled()
  expect(fake.setSetting).not.toHaveBeenCalled()
})

describe('direct Studio GET authorization', () => {
  it.each<Record<string, string>>([{ s: '' }, { s: '0'.repeat(32) }, { e: '1' }, { e: 'NaN' }, { job: '8' }])(
    'rejects invalid, expired, or other-job signatures before DB/filesystem reads: %j', async (params) => {
      image()
      await failure(await GET(request(params)), 403, /서명|만료/)
      expect(fake.listImages).not.toHaveBeenCalled()
      expect(fake.realpath).not.toHaveBeenCalled()
    },
  )
  it.each(['0', '-1', '1.5', 'NaN', '9007199254740992'])('rejects invalid job %s', async (job) => {
    await failure(await GET(request({ job })), 400, /잡/)
    expect(fake.listImages).not.toHaveBeenCalled()
  })
  it('never downloads an image belonging to another signed job or silently drops its ID', async () => {
    image()
    image(2, png, { job_id: 8 })
    await failure(await GET(request({ ids: '1,2' })), 404, /이 잡에서 내려받을 수 없는 이미지/)
    expect(fake.listImages).toHaveBeenCalledWith(7)
    expect(fake.open).not.toHaveBeenCalled()
  })
  it.each(['oops', '1,nope', '1,', '-1', '1.5'])('rejects malformed selection %s instead of downloading all', async (ids) => {
    image()
    await failure(await GET(request({ ids })), 400, /이미지 선택이 올바르지/)
    expect(fake.listImages).not.toHaveBeenCalled()
  })
  it('returns 404 for an empty job', async () => {
    await failure(await GET(request()), 404, /이미지/)
  })
})

describe('Studio file verification', () => {
  it.each(['/secret.png', '/synthetic/media/uploads/1.png', `${root}-other/1.png`, `${root}/../1.png`, root])(
    'rejects lexical escape %s before filesystem access', async (path) => {
      image(1, png, { path })
      await failure(await GET(request()), 403, /스튜디오 폴더 밖/)
      expect(fake.realpath).not.toHaveBeenCalled()
    },
  )
  it('rejects a symlink escape before opening it', async () => {
    const row = image()
    fake.links.set(row.path, '/synthetic/media/uploads/private.png')
    await failure(await GET(request()), 403, /스튜디오 폴더 밖/)
    expect(fake.open).not.toHaveBeenCalled()
  })
  it.each([null, '', 'unknown', 'g'.repeat(64), 'a'.repeat(63), 'A'.repeat(64)])(
    'fails closed for missing/invalid legacy hash %s without certifying or modifying it', async (sha256) => {
      const row = image(1, png, { sha256 })
      await failure(await GET(request()), 409, /^저장된 해시가 없거나 올바르지 않아 기존 파일의 동일성을 검증할 수 없습니다\. 파일과 이력을 수동으로 확인해 주세요\.$/)
      expect(row.sha256).toBe(sha256)
      expect(fake.realpath).not.toHaveBeenCalled()
    },
  )
  it('rejects changed bytes even when the path, inode, size and times are unchanged', async () => {
    const row = image()
    fake.files.get(row.path)!.data[10] ^= 1
    await failure(await GET(request()), 409, /저장된 해시와 일치하지/)
    expect(row.sha256).toBe(hash(png))
    expect(fake.close).toHaveBeenCalledOnce()
  })
  it('hashes the exact read buffer, not a separate pre-read digest', async () => {
    image()
    fake.read.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
      const result = read(...args)
      args[1][10] ^= 1
      return result
    })
    await failure(await GET(request()), 409, /저장된 해시와 일치하지/)
  })
  it('rejects replacement between preflight and open before allocating/reading', async () => {
    image()
    fake.fstat.mockResolvedValueOnce({ ...stats(fake.files.values().next().value!), ino: 99 })
    await failure(await GET(request()), 409, /이미지 파일이 변경/)
    expect(fake.read).not.toHaveBeenCalled()
    expect(fake.close).toHaveBeenCalledOnce()
  })
  it('rejects replacement of the path while its original file descriptor is being read', async () => {
    const row = image()
    fake.read.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
      fake.files.set(row.path, { data: png, ino: 99 })
      return read(...args)
    })
    await failure(await GET(request()), 409, /이미지 파일이 변경/)
  })
  it('rejects a symlink swapped outside Studio during the read', async () => {
    const row = image()
    fake.realpath.mockResolvedValueOnce(row.path).mockResolvedValueOnce('/private/replaced.png')
    await failure(await GET(request()), 403, /스튜디오 폴더 밖/)
    expect(fake.close).toHaveBeenCalledOnce()
  })
  it('handles O_NOFOLLOW rejection as a conflict', async () => {
    image()
    fake.open.mockRejectedValueOnce(Object.assign(new Error('Synthetic symlink swap'), { code: 'ELOOP' }))
    await failure(await GET(request()), 409, /이미지 파일이 변경/)
    expect(fake.read).not.toHaveBeenCalled()
  })
  it('rejects non-regular files without opening them', async () => {
    const row = image()
    fake.files.get(row.path)!.regular = false
    await failure(await GET(request()), 409, /일반 파일이 아닙니다/)
    expect(fake.open).not.toHaveBeenCalled()
  })
  it('rejects a non-regular file substituted at open', async () => {
    image()
    fake.fstat.mockResolvedValueOnce({ ...stats(fake.files.values().next().value!), isFile: () => false })
    await failure(await GET(request()), 409, /이미지 파일이 변경/)
    expect(fake.read).not.toHaveBeenCalled()
  })
  it('rejects verified but unsupported magic bytes rather than trusting .png', async () => {
    image(1, Buffer.from('<html>not an image</html>'))
    await failure(await GET(request()), 409, /JPEG 또는 PNG 형식이 아닙니다/)
  })
})

describe('bounded, all-or-nothing downloads', () => {
  it.each([0, IMAGE_MAX_BYTES + 1, Number.MAX_SAFE_INTEGER + 1])('rejects size %s before allocation', async (size) => {
    image()
    const row = image(2)
    fake.files.get(row.path)!.size = size
    await failure(await GET(request()), 413, /비어 있거나 허용 용량을 초과/)
    expect(fake.open).not.toHaveBeenCalled()
    expect(fake.read).not.toHaveBeenCalled()
  })
  it('uses actual stat size rather than trusting stored byte counts', async () => {
    const row = image(1, png, { bytes: 1 })
    fake.files.get(row.path)!.size = IMAGE_MAX_BYTES + 1
    await failure(await GET(request()), 413, /허용 용량을 초과/)
    expect(fake.open).not.toHaveBeenCalled()
  })
  it.each<Record<string, string>>([{}, { ids: '1,2,3,4,5,6,7,8,9' }])('caps explicit and whole-job selections at eight files: %j', async (params) => {
    for (let id = 1; id <= 9; id++) image(id)
    await failure(await GET(request(params)), 413, /이미지 수가 제한을 초과/)
    expect(fake.open).not.toHaveBeenCalled()
  })
  it('accepts eight images within the aggregate cap', async () => {
    for (let id = 1; id <= 8; id++) image(id)
    const response = await GET(request())
    expect(response.status).toBe(200)
    const zip = Buffer.from(await response.arrayBuffer())
    expect(zip.readUInt16LE(zip.length - 12)).toBe(8)
  })
  it('bounds reads to preflight size plus one byte even if the file grows', async () => {
    image()
    fake.read.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
      args[0].data = Buffer.concat([png, Buffer.alloc(100)])
      return read(...args)
    })
    await failure(await GET(request()), 409, /이미지 파일이 변경/)
    expect(fake.read).toHaveBeenCalledOnce()
    expect(fake.read.mock.calls[0][1].length).toBe(png.length + 1)
  })
  it('rejects truncation during a read', async () => {
    image()
    fake.read.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
      args[0].data = png.subarray(0, 10)
      return read(...args)
    })
    await failure(await GET(request()), 409, /이미지 파일이 변경/)
  })
  it('does not return a single image when a selected file is missing', async () => {
    image()
    const missing = image(2)
    fake.files.delete(missing.path)
    await failure(await GET(request({ ids: '1,2' })), 404, /없거나 읽을 수 없어 전체 다운로드를 중단/)
    expect(fake.open).not.toHaveBeenCalled()
  })
  it('does not return a partial ZIP when the last selected image has changed', async () => {
    image()
    image(2)
    const changed = image(3)
    fake.files.get(changed.path)!.data[10] ^= 1
    await failure(await GET(request({ ids: '1,2,3' })), 409, /저장된 해시와 일치하지/)
    expect(fake.close).toHaveBeenCalledTimes(3)
  })
  it('does not return a partial download when a later read fails', async () => {
    image()
    image(2)
    fake.read.mockImplementation(async (...args: Parameters<typeof read>) => {
      if (args[0].ino === 2) throw new Error('Synthetic read failure')
      return read(...args)
    })
    await failure(await GET(request()), 404, /없거나 읽을 수 없어 전체 다운로드를 중단/)
    expect(fake.close).toHaveBeenCalledTimes(2)
  })
})

describe('verified image and ZIP responses', () => {
  it.each([
    { data: png, type: 'image/png', name: 'photo.jpg' },
    { data: jpeg, type: 'image/jpeg', name: 'photo.png' },
  ])('returns exact $type bytes using magic, not extension', async ({ data, type, name }) => {
    image(1, data, { path: `${root}/${name}` })
    const response = await GET(request({ ids: '1,1' }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe(type)
    expect(response.headers.get('Content-Length')).toBe(String(data.length))
    expect(response.headers.get('Content-Disposition')).toContain(`filename="${name}"`)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    const bytes = Buffer.from(await response.arrayBuffer())
    expect(bytes).toEqual(data)
    expect(hash(bytes)).toBe(fake.rows[0].sha256)
    expect(fake.close).toHaveBeenCalledOnce()
  })
  it('handles short filesystem reads without truncating the response', async () => {
    image()
    fake.read.mockImplementation(async (file, buffer, offset, length, position) => read(file, buffer, offset, Math.min(length, 2), position))
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
  })
  it('preserves every selected JPEG/PNG buffer in the ZIP', async () => {
    image(1, jpeg, { path: `${root}/photo.jpg` })
    image(2, png, { path: `${root}/photo.png` })
    const response = await GET(request({ ids: '1,2' }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/zip')
    expect(response.headers.get('Content-Disposition')).toContain('studio-7.zip')
    const zip = Buffer.from(await response.arrayBuffer())
    expect(response.headers.get('Content-Length')).toBe(String(zip.length))
    let offset = 0
    for (const [name, data] of [['photo.jpg', jpeg], ['photo.png', png]] as const) {
      expect(zip.readUInt32LE(offset)).toBe(0x04034b50)
      const size = zip.readUInt32LE(offset + 18)
      const nameLength = zip.readUInt16LE(offset + 26)
      expect(zip.subarray(offset + 30, offset + 30 + nameLength).toString()).toBe(name)
      offset += 30 + nameLength
      expect(zip.subarray(offset, offset + size)).toEqual(data)
      offset += size
    }
    expect(zip.readUInt16LE(zip.length - 12)).toBe(2)
  })
})
