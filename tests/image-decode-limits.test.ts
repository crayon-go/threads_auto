import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IMAGE_MAX_DECODE_PIXELS,
  IMAGE_MAX_CONCURRENT_OPERATIONS,
  IMAGE_MAX_WAITING_OPERATIONS,
  IMAGE_ADMISSION_WAIT_MS,
  IMAGE_TRANSFORM_TIMEOUT_SECONDS,
  prepareForImageEdit,
  prepareImage,
  readImageInfo,
  readImageInfoWithDigest,
} from '../src/lib/media/image-prep'

const mocks = vi.hoisted(() => ({
  sharp: vi.fn(), metadata: vi.fn(), stats: vi.fn(), toBuffer: vi.fn(),
  rotate: vi.fn(), raw: vi.fn(), resize: vi.fn(), jpeg: vi.fn(), timeout: vi.fn(),
  readFile: vi.fn(), mkdir: vi.fn(), writeFile: vi.fn(), unlink: vi.fn(),
}))
vi.mock('sharp', () => ({ default: mocks.sharp }))
vi.mock('node:fs/promises', () => ({ default: mocks }))

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.sharp.mockReturnValue(mocks)
  for (const method of ['rotate', 'raw', 'resize', 'jpeg', 'timeout'] as const) {
    mocks[method].mockReturnValue(mocks)
  }
  mocks.metadata.mockResolvedValue({ width: 640, height: 480, format: 'jpeg', pages: 1 })
  mocks.stats.mockResolvedValue({})
  mocks.toBuffer.mockImplementation(async (options?: unknown) => options
    ? { data: Buffer.from('raw'), info: { width: 640, height: 480 } }
    : Buffer.from('encoded'))
  mocks.readFile.mockResolvedValue(Buffer.from('synthetic'))
  mocks.mkdir.mockResolvedValue(undefined)
  mocks.writeFile.mockResolvedValue(undefined)
  mocks.unlink.mockResolvedValue(undefined)
})

describe('image decode resource bounds', () => {
  it('keeps digest inspection in the shared path-only queue through full decoding', async () => {
    expect(readImageInfoWithDigest).toBeTypeOf('function')
    const decode = deferred()
    mocks.stats.mockReturnValueOnce(decode.promise).mockReturnValueOnce(decode.promise)
    const calls = [
      readImageInfoWithDigest('/synthetic/digest.jpg'),
      readImageInfo('/synthetic/plain.jpg'),
      readImageInfoWithDigest('/synthetic/queued.jpg'),
    ]
    const outcomes = Promise.allSettled(calls)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.readFile.mock.calls).toEqual([['/synthetic/digest.jpg'], ['/synthetic/plain.jpg']])
      expect(mocks.stats).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(IMAGE_ADMISSION_WAIT_MS)
      await expect(calls[2]).rejects.toMatchObject({ code: 'IMAGE_PREP_BUSY' })
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
    } finally {
      decode.resolve()
      await outcomes
    }
    expect(await calls[0]).toMatchObject({ info: { width: 640 }, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await calls[1]).toEqual({ width: 640, height: 480, format: 'jpeg', bytes: 9 })
    await expect(readImageInfoWithDigest('/synthetic/retry.jpg')).resolves.toMatchObject({ info: { width: 640 } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('documents a 50 MP budget, two active slots and eight waiters with a 30-second deadline', () => {
    expect(IMAGE_MAX_DECODE_PIXELS).toBe(50_000_000)
    expect(IMAGE_MAX_CONCURRENT_OPERATIONS).toBe(2)
    expect(IMAGE_MAX_WAITING_OPERATIONS).toBe(8)
    expect(IMAGE_ADMISSION_WAIT_MS).toBe(30_000)
  })

  it.each([
    { width: 10_000, height: 5_001 },
    { width: 0, height: 480 },
    { width: undefined, height: 480 },
    { width: Infinity, height: 480 },
    { width: 640, height: NaN },
    { width: 640, height: -1 },
    { width: 640.5, height: 480 },
    { width: 640, height: 480, pages: 2 },
    { width: 640, height: 480, pages: 0 },
  ])('rejects unsafe metadata before any full decode: %o', async (metadata) => {
    mocks.metadata.mockResolvedValue({ format: 'jpeg', ...metadata })
    await expect(readImageInfo('/synthetic/source.jpg')).rejects.toThrow()
    await expect(prepareImage('/synthetic/source.jpg', '/synthetic/out')).rejects.toThrow()
    expect(mocks.stats).not.toHaveBeenCalled()
    expect(mocks.raw).not.toHaveBeenCalled()
    expect(mocks.toBuffer).not.toHaveBeenCalled()
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })

  it.each([[8000, 6000], [10_000, 5000]])('allows %i x %i metadata without allocating pixels in the test', async (width, height) => {
    mocks.metadata.mockResolvedValue({ width, height, format: 'jpeg' })
    expect(await readImageInfo('/synthetic/source.jpg')).toMatchObject({ width, height })
    expect(mocks.stats).toHaveBeenCalledOnce()
    expect(mocks.raw).not.toHaveBeenCalled()
    expect(mocks.toBuffer).not.toHaveBeenCalled()
  })

  it.each([
    { width: 1000, height: 200, orientation: 6 },
    { width: 3200, height: 100 },
  ])('rejects unfixable oriented preparation dimensions before decoding: %o', async (metadata) => {
    mocks.metadata.mockResolvedValue({ format: 'jpeg', ...metadata })
    await expect(prepareImage('/synthetic/source.jpg', '/synthetic/out')).rejects.toThrow()
    expect(mocks.stats).not.toHaveBeenCalled()
    expect(mocks.toBuffer).not.toHaveBeenCalled()
  })

  it('sets strict decode bounds on input, conversion, and output inspection pipelines', async () => {
    await prepareImage('/synthetic/wrong.png', '/synthetic/out')
    expect(mocks.sharp).toHaveBeenCalledTimes(5)
    for (const [, options] of mocks.sharp.mock.calls) {
      expect(options).toEqual({ failOn: 'warning', limitInputPixels: IMAGE_MAX_DECODE_PIXELS })
    }
    expect(mocks.stats).toHaveBeenCalledTimes(2)
    expect(mocks.raw).not.toHaveBeenCalled()
    expect(mocks.timeout).toHaveBeenCalledWith({ seconds: IMAGE_TRANSFORM_TIMEOUT_SECONDS })
    expect(IMAGE_TRANSFORM_TIMEOUT_SECONDS).toBeGreaterThan(0)
    expect(mocks.writeFile).toHaveBeenCalledOnce()
  })

  it('finishes five normal concurrent calls in FIFO admission order without reading queued paths', async () => {
    const gates = Array.from({ length: 5 }, () => deferred())
    for (const gate of gates) mocks.stats.mockImplementationOnce(() => gate.promise)
    const paths = gates.map((_, i) => `/synthetic/source-${i}.jpg`)
    const calls = [
      readImageInfo(paths[0]),
      prepareImage(paths[1], '/synthetic/out', { maxWidth: 1440 }),
      prepareImage(paths[2], '/synthetic/out'),
      readImageInfo(paths[3]),
      prepareImage(paths[4], '/synthetic/out', { maxWidth: 1440 }),
    ]
    const outcomes = Promise.allSettled(calls)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.readFile.mock.calls).toEqual(paths.slice(0, 2).map((p) => [p]))
      expect(mocks.stats).toHaveBeenCalledTimes(2)
      // Completing the second active operation must admit the oldest waiter, not a new arrival.
      for (const [completed, admitted] of [[1, 3], [0, 4], [2, 5]]) {
        gates[completed].resolve()
        await calls[completed]
        await vi.advanceTimersByTimeAsync(0)
        expect(mocks.readFile.mock.calls).toEqual(paths.slice(0, admitted).map((p) => [p]))
        expect(mocks.stats).toHaveBeenCalledTimes(admitted)
      }
    } finally {
      for (const gate of gates) gate.resolve()
      await outcomes
    }
    expect((await outcomes).every((outcome) => outcome.status === 'fulfilled')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('admits two active calls and eight path-only waiters, rejecting only overflow', async () => {
    const decode = deferred()
    mocks.stats.mockReturnValue(decode.promise)
    const settled = vi.fn()
    const calls = Array.from({ length: 10 }, (_, i) => readImageInfo(`/synthetic/source-${i}.jpg`).finally(settled))
    const outcomes = Promise.allSettled(calls)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).not.toHaveBeenCalled()
      await expect(readImageInfo('/synthetic/excess.jpg')).rejects.toMatchObject({ code: 'IMAGE_PREP_BUSY' })
      await expect(prepareImage('/synthetic/excess.jpg', '/synthetic/out')).rejects.toMatchObject({ code: 'IMAGE_PREP_BUSY' })
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
      expect(mocks.stats).toHaveBeenCalledTimes(2)
      expect(mocks.writeFile).not.toHaveBeenCalled()
    } finally {
      decode.resolve()
      await outcomes
    }
    expect((await outcomes).every((outcome) => outcome.status === 'fulfilled')).toBe(true)
    expect(mocks.readFile).toHaveBeenCalledTimes(10)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('removes expired waiters without running them or freeing active native work, then admits a fresh retry', async () => {
    const decode = deferred()
    mocks.stats.mockReturnValueOnce(decode.promise).mockReturnValueOnce(decode.promise)
    const activeSettled = vi.fn()
    const active = Promise.allSettled([
      readImageInfo('/synthetic/active.jpg').finally(activeSettled),
      prepareImage('/synthetic/active.jpg', '/synthetic/out', { maxWidth: 1440 }).finally(activeSettled),
    ])
    const waitingSettled = vi.fn()
    const waiting = Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
      prepareImage(`/synthetic/expired-${i}.png`, '/synthetic/out').finally(waitingSettled)))
    let retry: Promise<unknown> | undefined
    try {
      await vi.advanceTimersByTimeAsync(29_999)
      expect(waitingSettled).not.toHaveBeenCalled()
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(await waiting).toEqual(Array.from({ length: 8 }, () => ({
        status: 'rejected', reason: expect.objectContaining({ code: 'IMAGE_PREP_BUSY' }),
      })))
      expect(activeSettled).not.toHaveBeenCalled()
      retry = readImageInfo('/synthetic/retry.jpg')
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
    } finally {
      decode.reject(new Error('Synthetic native decode failure'))
      await active
      await waiting
      await retry
    }
    expect(await active).toEqual(Array.from({ length: 2 }, () => ({
      status: 'rejected', reason: expect.objectContaining({ message: 'Synthetic native decode failure' }),
    })))
    expect(mocks.readFile.mock.calls).toEqual([
      ['/synthetic/active.jpg'], ['/synthetic/active.jpg'], ['/synthetic/retry.jpg'],
    ])
    expect(mocks.writeFile).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not admit an expired waiter even if its timer callback has not run yet', async () => {
    const decode = deferred()
    mocks.stats.mockReturnValueOnce(decode.promise).mockReturnValueOnce(decode.promise)
    const active = Promise.allSettled([readImageInfo('/synthetic/first.jpg'), readImageInfo('/synthetic/second.jpg')])
    const waiting = Promise.allSettled([prepareImage('/synthetic/expired.png', '/synthetic/out')])
    try {
      await vi.advanceTimersByTimeAsync(0)
      vi.setSystemTime(Date.now() + 30_000)
    } finally {
      decode.resolve()
      await active
      await waiting
    }
    expect(await waiting).toEqual([{ status: 'rejected', reason: expect.objectContaining({ code: 'IMAGE_PREP_BUSY' }) }])
    expect(mocks.readFile).toHaveBeenCalledTimes(2)
    expect(mocks.writeFile).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['readFile', 'metadata', 'stats', 'toBuffer', 'mkdir', 'writeFile'] as const)(
    'releases admission after %s errors', async (method) => {
      mocks[method].mockRejectedValue(new Error(`Synthetic ${method} failure`))
      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(prepareImage('/synthetic/wrong.png', '/synthetic/out')).rejects.toThrow(`Synthetic ${method} failure`)
      }
    },
  )

  it('keeps preparation pending and its slot occupied through failed-write cleanup', async () => {
    const write = deferred()
    const cleanup = deferred()
    const writing = deferred()
    const cleaning = deferred()
    mocks.writeFile.mockImplementation(() => { writing.resolve(); return write.promise })
    mocks.unlink.mockImplementation(() => { cleaning.resolve(); return cleanup.promise })
    const first = prepareImage('/synthetic/wrong.png', '/synthetic/out')
    const second = prepareForImageEdit('/synthetic/wrong.png', '/synthetic/out')
    const settled = vi.fn()
    const outcomes = Promise.allSettled([first, second]).then(settled)
    const queuedSettled = vi.fn()
    const queued = Promise.allSettled([readImageInfo('/synthetic/queued.jpg').finally(queuedSettled)])
    try {
      await writing.promise
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
      expect(queuedSettled).not.toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
      write.reject(new Error('Synthetic disk full'))
      await cleaning.promise
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
      expect(queuedSettled).not.toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
    } finally {
      write.reject(new Error('Synthetic disk full'))
      cleanup.resolve()
      await outcomes
      await queued
    }
    expect(await queued).toEqual([{ status: 'fulfilled', value: expect.objectContaining({ width: 640 }) }])
    expect(await readImageInfo('/synthetic/next.jpg')).toMatchObject({ width: 640 })
  })
})
