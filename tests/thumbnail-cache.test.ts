import { expect, it, vi } from 'vitest'
import { cachedThumbnail } from '../src/lib/media/thumbnail-cache'

it('coalesces simultaneous conversions, distinguishes widths and retries failed conversions', async () => {
  let finish!: (bytes: Buffer) => void
  const render = vi.fn(() => new Promise<Buffer>((resolve) => { finish = resolve }))
  const first = cachedThumbnail('concurrent', 480, render)
  const second = cachedThumbnail('concurrent', 480, render)
  await Promise.resolve()
  expect(render).toHaveBeenCalledTimes(1)
  finish(Buffer.from('jpeg'))
  expect(await first).toEqual(await second)
  expect(await cachedThumbnail('concurrent', 480, render)).toEqual(Buffer.from('jpeg'))
  const otherWidth = vi.fn(async () => Buffer.from('small jpeg'))
  expect(await cachedThumbnail('concurrent', 160, otherWidth)).toEqual(Buffer.from('small jpeg'))
  expect(otherWidth).toHaveBeenCalledOnce()

  const retry = vi.fn<() => Promise<Buffer>>()
    .mockRejectedValueOnce(new Error('decode failed')).mockResolvedValue(Buffer.from('retry'))
  await expect(cachedThumbnail('failure', 480, retry)).rejects.toThrow('decode failed')
  expect(await cachedThumbnail('failure', 480, retry)).toEqual(Buffer.from('retry'))
  expect(retry).toHaveBeenCalledTimes(2)
})

it('evicts old thumbnails to keep memory bounded and does not retain oversized results', async () => {
  const render = vi.fn(async () => Buffer.alloc(1024 * 1024))
  await cachedThumbnail('oldest', 480, render)
  for (let i = 0; i < 33; i++) await cachedThumbnail(`eviction-${i}`, 480, render)
  const again = vi.fn(async () => Buffer.from('regenerated'))
  await cachedThumbnail('oldest', 480, again)
  expect(again).toHaveBeenCalledOnce()
  const large = vi.fn(async () => Buffer.alloc(32 * 1024 * 1024 + 1))
  await cachedThumbnail('oversized', 480, large)
  await cachedThumbnail('oversized', 480, large)
  expect(large).toHaveBeenCalledTimes(2)
})
