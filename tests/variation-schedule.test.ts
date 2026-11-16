import { beforeEach, expect, it, vi } from 'vitest'
import { getSettings, setSettings } from '@/lib/settings'

const enqueue = vi.fn(async () => 'photo.jpg')
vi.mock('@/lib/clients/azure-image', () => ({ isAzureImageConfigured: () => true }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true }))
vi.mock('@/lib/services/variation-queue', () => ({ enqueueNextAutoVariation: () => enqueue() }))

const { makeVariations, nextVariationGapMs } = await import('@/lib/scheduler/jobs')

const T0 = Date.parse('2026-11-16T08:00:00Z')

beforeEach(() => {
  enqueue.mockClear()
  setSettings({ image_variation_enabled: true, variation_next_at: '' })
})

it('picks a whole-second gap between 11:00 and 15:00', () => {
  expect(nextVariationGapMs(() => 0)).toBe(11 * 60_000)
  expect(nextVariationGapMs(() => 0.999999)).toBe(15 * 60_000)
  for (let i = 0; i < 1000; i++) {
    const ms = nextVariationGapMs()
    expect(ms % 1000).toBe(0)
    expect(ms).toBeGreaterThanOrEqual(11 * 60_000)
    expect(ms).toBeLessThanOrEqual(15 * 60_000)
  }
})

it('enqueues once, then waits until the stored time', async () => {
  await makeVariations(T0)
  expect(enqueue).toHaveBeenCalledTimes(1)
  const due = Date.parse(getSettings().variation_next_at)
  expect(due - T0).toBeGreaterThanOrEqual(11 * 60_000)
  expect(due - T0).toBeLessThanOrEqual(15 * 60_000)

  await makeVariations(T0 + 1000)
  await makeVariations(due - 1000)
  expect(enqueue).toHaveBeenCalledTimes(1)

  await makeVariations(due)
  expect(enqueue).toHaveBeenCalledTimes(2)
})

it('ignores a stored time further away than the longest gap', async () => {
  setSettings({ variation_next_at: '2026-11-17T08:00:00Z' })
  await makeVariations(T0)
  expect(enqueue).toHaveBeenCalledTimes(1)
})

it('does nothing while variation is switched off', async () => {
  setSettings({ image_variation_enabled: false })
  await makeVariations(T0)
  expect(enqueue).not.toHaveBeenCalled()
  expect(getSettings().variation_next_at).toBe('')
})
