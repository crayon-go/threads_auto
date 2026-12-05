import path from 'node:path'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkImage, phoneFinish, prepareForImageEdit, prepareImage, readImageInfo, readImageInfoWithDigest, reframeBox, toneShift } from '../src/lib/media/image-prep'

const disk = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  readFile: vi.fn(), mkdir: vi.fn(), writeFile: vi.fn(), unlink: vi.fn(),
}))
vi.mock('node:fs/promises', () => ({ default: disk }))

beforeEach(() => {
  disk.files.clear()
  disk.readFile.mockReset().mockImplementation(async (file: string) => {
    const bytes = disk.files.get(file)
    if (!bytes) throw new Error(`No synthetic file: ${file}`)
    return Buffer.from(bytes)
  })
  disk.mkdir.mockReset().mockResolvedValue(undefined)
  disk.writeFile.mockReset().mockImplementation(async (file: string, bytes: Buffer, options: { flag: string }) => {
    expect(options.flag).toBe('wx')
    if (disk.files.has(file)) throw Object.assign(new Error('Exists'), { code: 'EEXIST' })
    disk.files.set(file, Buffer.from(bytes))
  })
  disk.unlink.mockReset().mockImplementation(async (file: string) => { disk.files.delete(file) })
})

async function image(width: number, height: number, format: 'png' | 'jpeg' = 'jpeg', orientation?: number) {
  let pipeline = sharp({ create: { width, height, channels: 3, background: '#6a93c1' } })
  if (orientation) pipeline = pipeline.withMetadata({ orientation })
  return pipeline[format]().toBuffer()
}

describe('image preparation with synthetic buffers and a mocked filesystem', () => {
  it.each(['jpeg', 'png'] as const)('binds the digest to the decoded %s buffer, not a later path read', async (format) => {
    const file = `/synthetic/digest.${format}`
    const bytes = await image(640, 480, format)
    disk.files.set(file, bytes)
    disk.readFile.mockImplementationOnce(async (p: string) => {
      const captured = Buffer.from(disk.files.get(p)!)
      disk.files.set(p, Buffer.from('corrupt replacement'))
      return captured
    })
    expect(await readImageInfoWithDigest(file)).toEqual({
      info: { width: 640, height: 480, format, bytes: bytes.length },
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    expect(disk.readFile).toHaveBeenCalledExactlyOnceWith(file)
    expect(disk.files.get(file)).toEqual(Buffer.from('corrupt replacement'))
    expect(disk.writeFile).not.toHaveBeenCalled()
  })

  it.each(['jpeg', 'png'] as const)('preserves a valid %s original without writing', async (format) => {
    const file = `/synthetic/original.${format === 'jpeg' ? 'jpg' : 'png'}`
    const bytes = await image(640, 480, format)
    disk.files.set(file, bytes)
    expect(await prepareImage(file, '/synthetic/output')).toEqual({
      path: file, created: false, info: { width: 640, height: 480, format, bytes: bytes.length },
    })
    expect(disk.writeFile).not.toHaveBeenCalled()
    expect(disk.files.get(file)).toEqual(bytes)
  })

  it('checks oriented width, not the longer side', async () => {
    disk.files.set('/synthetic/portrait.jpg', await image(1000, 200, 'jpeg', 6))
    expect(await readImageInfo('/synthetic/portrait.jpg')).toMatchObject({ width: 200, height: 1000 })
    await expect(prepareImage('/synthetic/portrait.jpg', '/synthetic/output')).rejects.toThrow('320')
    expect(checkImage({ width: 200, height: 1000, format: 'jpeg', bytes: 100 })).not.toBeNull()
    expect(checkImage({ width: 320, height: 1000, format: 'jpeg', bytes: 100 })).toBeNull()
  })

  it.each([2, 3, 4, 5, 6, 7, 8])('normalizes EXIF orientation %i even when size and byte limits already fit', async (orientation) => {
    const original = await image(800, 400, 'jpeg', orientation)
    const width = orientation >= 5 ? 400 : 800
    const height = orientation >= 5 ? 800 : 400
    disk.files.set('/synthetic/exif.jpg', original)
    expect(await readImageInfo('/synthetic/exif.jpg')).toMatchObject({ width, height })
    const prepared = await prepareImage('/synthetic/exif.jpg', '/synthetic/output')
    expect(prepared).toMatchObject({ created: true, info: { width, height, format: 'jpeg' } })
    const meta = await sharp(disk.files.get(prepared.path)!).metadata()
    expect(meta.orientation).toBeUndefined()
    expect(meta.width).toBe(width)
    expect(meta.height).toBe(height)
    expect(disk.files.get('/synthetic/exif.jpg')).toEqual(original)
  })

  it('fully decodes images instead of trusting valid metadata in a truncated JPEG', async () => {
    const bytes = await image(640, 480)
    const corrupt = bytes.subarray(0, bytes.length - 80)
    expect((await sharp(corrupt).metadata()).width).toBe(640)
    disk.files.set('/synthetic/truncated.jpg', corrupt)
    await expect(readImageInfo('/synthetic/truncated.jpg')).rejects.toThrow()
    await expect(readImageInfoWithDigest('/synthetic/truncated.jpg')).rejects.toThrow()
    await expect(prepareImage('/synthetic/truncated.jpg', '/synthetic/output')).rejects.toThrow()
    expect(disk.writeFile).not.toHaveBeenCalled()
  })

  it('fits oriented dimensions, writes real JPEGs to unique paths, and never overwrites', async () => {
    const bytes = await image(800, 2000, 'jpeg', 6)
    disk.files.set('/synthetic/large.png', bytes)
    const [first, second] = await Promise.all([
      prepareImage('/synthetic/large.png', '/synthetic/output'),
      prepareForImageEdit('/synthetic/large.png', '/synthetic/output'),
    ])
    for (const result of [first, second]) {
      expect(result.info.width).toBe(1440)
      expect(result.info.bytes).toBeLessThanOrEqual(8 * 1024 * 1024)
      expect(path.extname(result.path)).toBe('.jpg')
      expect((await sharp(disk.files.get(result.path)!).metadata()).format).toBe('jpeg')
    }
    expect(first.path).not.toBe(second.path)
    expect(disk.files.get('/synthetic/large.png')).toEqual(bytes)
  })

  it('always re-saves image-edit inputs, even a JPEG already within limits', async () => {
    // 2026-12-06 — 폭이 딱 1440px 인 JPEG 를 그대로 보냈다가 편집 API 가 400 으로 거절했다
    disk.files.set('/synthetic/fits.jpg', await image(1440, 1080, 'jpeg'))
    expect((await prepareImage('/synthetic/fits.jpg', '/synthetic/output')).created).toBe(false)
    const edit = await prepareForImageEdit('/synthetic/fits.jpg', '/synthetic/output')
    expect(edit).toMatchObject({ created: true, info: { width: 1440, height: 1080, format: 'jpeg' } })
    expect(edit.path).not.toBe('/synthetic/fits.jpg')
  })

  it('corrects a mismatched extension even without resizing', async () => {
    disk.files.set('/synthetic/wrong.png', await image(640, 480))
    const result = await prepareImage('/synthetic/wrong.png', '/synthetic/output')
    expect(result.created).toBe(true)
    expect(result.path).toMatch(/\.jpg$/)
  })

  it('finishes five parallel preparations of a small synthetic source without discarding outputs', async () => {
    const source = '/synthetic/parallel.png'
    disk.files.set(source, await image(640, 480))
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => prepareForImageEdit(source, '/synthetic/output')))
    const results = outcomes.map((outcome) => {
      if (outcome.status === 'rejected') throw outcome.reason
      return outcome.value
    })
    expect(new Set(results.map((result) => result.path)).size).toBe(5)
    for (const result of results) {
      expect(result).toMatchObject({ created: true, info: { width: 640, height: 480, format: 'jpeg' } })
      expect(disk.files.has(result.path)).toBe(true)
    }
    expect(disk.writeFile).toHaveBeenCalledTimes(5)
  })

  it('rejects unachievable byte caps without leaving an oversized output', async () => {
    disk.files.set('/synthetic/image.jpg', await image(640, 480))
    await expect(prepareImage('/synthetic/image.jpg', '/synthetic/output', { maxBytes: 1 })).rejects.toThrow('1B')
    expect(disk.writeFile).not.toHaveBeenCalled()
    expect(disk.files.size).toBe(1)
  })

  it.each([{ maxWidth: 319 }, { maxWidth: NaN }, { maxBytes: 0 }])('rejects invalid limits %o', async (limits) => {
    await expect(prepareImage('/synthetic/image.jpg', '/synthetic/output', limits)).rejects.toThrow('제한이 올바르지 않습니다')
  })

  it('rejects extreme aspect ratios and invalid dimensions', () => {
    expect(checkImage({ width: 3200, height: 100, format: 'png', bytes: 10 })).not.toBeNull()
    expect(checkImage({ width: 0, height: 100, format: 'png', bytes: 10 })).not.toBeNull()
  })

  it('removes only its partial output when an exclusive write fails', async () => {
    disk.files.set('/synthetic/source.jpg', await image(1600, 800))
    disk.writeFile.mockImplementationOnce(async (file: string) => {
      disk.files.set(file, Buffer.from('partial'))
      throw new Error('Synthetic disk full')
    })
    await expect(prepareImage('/synthetic/source.jpg', '/synthetic/output')).rejects.toThrow('disk full')
    expect([...disk.files.keys()]).toEqual(['/synthetic/source.jpg'])
  })

  it('does not delete a pre-existing file if exclusive creation fails', async () => {
    disk.files.set('/synthetic/source.jpg', await image(1600, 800))
    disk.writeFile.mockRejectedValueOnce(Object.assign(new Error('Exists'), { code: 'EEXIST' }))
    await expect(prepareImage('/synthetic/source.jpg', '/synthetic/output')).rejects.toThrow('Exists')
    expect(disk.unlink).not.toHaveBeenCalled()
  })
})

it('re-saves a compliant photo without its location and camera metadata when asked', async () => {
  const file = '/synthetic/with-meta.jpg'
  const bytes = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#6a93c1' } })
    .withExif({ IFD0: { Make: 'SyntheticCam', Model: 'Model X' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '37/1 33/1 0/1' } })
    .jpeg().toBuffer()
  expect((await sharp(bytes).metadata()).exif).toBeDefined()
  disk.files.set(file, bytes)
  // 규격에 맞으면 원래는 그대로 둔다
  expect(await prepareImage(file, '/synthetic/out')).toMatchObject({ path: file, created: false })
  const copy = await prepareImage(file, '/synthetic/out', { reencode: true })
  expect(copy.created).toBe(true)
  const meta = await sharp(disk.files.get(copy.path)!).metadata()
  expect(meta.exif).toBeUndefined()
  expect([meta.width, meta.height, meta.format]).toEqual([640, 480, 'jpeg'])
})

describe('phone finish (2026-11-17)', () => {
  it('re-encodes an in-spec AI PNG as a JPEG without its provenance metadata and with sensor-like grain', async () => {
    const file = '/synthetic/ai-result.png'
    // PNG 안에 출처 표시가 든 메타데이터 — 규격 안이라 예전에는 그대로 올라갔다
    const bytes = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#6a93c1' } })
      .withMetadata({ exif: { IFD0: { Software: 'OpenAI c2pa trainedAlgorithmicMedia' } } }).png().toBuffer()
    expect(bytes.includes('trainedAlgorithmicMedia')).toBe(true)
    disk.files.set(file, bytes)
    expect((await prepareImage(file, '/synthetic/out')).created).toBe(false)

    const finished = await prepareImage(file, '/synthetic/out', { phone: true })
    expect(finished.created).toBe(true)
    expect(finished.path.endsWith('.jpg')).toBe(true)
    const out = disk.files.get(finished.path)!
    expect(out.includes('trainedAlgorithmicMedia')).toBe(false)
    expect((await sharp(out).metadata()).exif).toBeUndefined()
    // 단색 배경에 노이즈가 들어가 픽셀이 더는 모두 같지 않다
    const stats = await sharp(out).stats()
    expect(stats.channels[0].stdev).toBeGreaterThan(1)
  })
})

describe('reframe (2026-11-17)', () => {
  it('tilts 0.3-0.8 degrees and crops only a few percent without ever showing the blank corners from tilting', async () => {
    for (const [w, h] of [[1086, 1448], [1254, 1254], [1440, 960]]) {
      for (const seed of [0, 0.25, 0.5, 0.999]) {
        let i = 0
        const random = () => [seed, 1 - seed, seed / 2, 0.7, 0.3][i++ % 5]
        const box = reframeBox(w, h, random)
        expect(Math.abs(box.angle)).toBeGreaterThanOrEqual(0.3)
        expect(Math.abs(box.angle)).toBeLessThanOrEqual(0.8)
        // 전체로 잘려 나가는 폭이 4.5% 를 넘지 않는다 (2026-11-18 사용자: 기울기 0.3~0.8°, 추가 자르기 1~2%)
        expect(box.extract.width / w).toBeGreaterThan(0.955)
        // 원래 비율을 거의 유지한다
        expect(Math.abs(box.extract.width / box.extract.height - w / h)).toBeLessThan(0.01)
      }
    }
    // 흰 사진을 기울이고 잘라도 검은 모서리가 남지 않는다 (노이즈 ±6 만 있다)
    const white = await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#ffffff' } }).png().toBuffer()
    for (let n = 0; n < 6; n++) {
      const out = await phoneFinish(white, 900, Math.random, true)
      let min = 255
      for (let k = 0; k < out.data.length; k++) min = Math.min(min, out.data[k])
      expect(min).toBeGreaterThan(230)
      expect(out.raw.width).toBeLessThanOrEqual(900)
    }
  })
})

describe('tone shift (2026-11-18)', () => {
  const fill = (r: number, g: number, b: number) => Buffer.from(Array.from({ length: 300 }, (_, i) => [r, g, b][i % 3]))
  it('pulls a warm bright photo slightly cooler and darker, a dark cool one slightly warmer and brighter, only by a few percent', () => {
    const warm = toneShift(fill(220, 180, 140), 3, () => 0.5)
    expect(warm.r).toBeLessThan(warm.b)
    expect(warm.g).toBeLessThan(1)
    const cool = toneShift(fill(50, 70, 110), 3, () => 0.5)
    expect(cool.r).toBeGreaterThan(cool.b)
    expect(cool.g).toBeGreaterThan(1)
    for (const t of [warm, cool, toneShift(fill(128, 128, 128), 3)]) {
      for (const v of [t.r, t.g, t.b]) { expect(v).toBeGreaterThan(0.92); expect(v).toBeLessThan(1.08) }
    }
  })
})
