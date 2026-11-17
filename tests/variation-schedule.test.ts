import { beforeEach, expect, it, vi } from 'vitest'
import { getSettings, setSettings } from '@/lib/settings'

const enqueue = vi.fn(async () => 'photo.jpg')
const queue = vi.hoisted(() => ({ jobs: [] as unknown[] }))
vi.mock('@/lib/clients/azure-image', () => ({ isAzureImageConfigured: () => true }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true }))
vi.mock('@/lib/services/variation-queue', () => ({
  enqueueNextAutoVariation: () => enqueue(),
  variationProgress: () => ({ jobs: queue.jobs, recent: [], concurrency: 5 }),
}))

const { makeVariations, nextVariationGapMs, nextVariationRun, variationEvery } = await import('@/lib/scheduler/jobs')

const T0 = Date.parse('2026-11-16T08:00:00Z')

beforeEach(() => {
  enqueue.mockClear()
  queue.jobs = []
  setSettings({ image_variation_enabled: true, variation_auto: true, variation_continuous: false,
    variation_gap_min: 11, variation_gap_max: 15, variation_next_at: '' })
})

it('picks a whole-second gap inside the chosen minute range', () => {
  expect(nextVariationGapMs({ min: 11, max: 15 }, () => 0)).toBe(11 * 60_000)
  expect(nextVariationGapMs({ min: 11, max: 15 }, () => 0.999999)).toBe(15 * 60_000)
  for (let i = 0; i < 1000; i++) {
    const ms = nextVariationGapMs({ min: 3, max: 5 })
    expect(ms % 1000).toBe(0)
    expect(ms).toBeGreaterThanOrEqual(3 * 60_000)
    expect(ms).toBeLessThanOrEqual(5 * 60_000)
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

it('uses the gap set on the media screen', async () => {
  setSettings({ variation_gap_min: 2, variation_gap_max: 3 })
  await makeVariations(T0)
  const due = Date.parse(getSettings().variation_next_at)
  expect(due - T0).toBeGreaterThanOrEqual(2 * 60_000)
  expect(due - T0).toBeLessThanOrEqual(3 * 60_000)
  expect(variationEvery()).toBe('2~3분마다')
})

it('ignores a stored time further away than the longest gap', async () => {
  setSettings({ variation_next_at: '2026-11-17T08:00:00Z' })
  await makeVariations(T0)
  expect(enqueue).toHaveBeenCalledTimes(1)
})

it('in nonstop mode adds the next photo only when the queue is empty', async () => {
  setSettings({ variation_continuous: true })
  queue.jobs = [{ assetId: 1 }]
  await makeVariations(T0)
  expect(enqueue).not.toHaveBeenCalled()
  queue.jobs = []
  await makeVariations(T0 + 1000)
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(getSettings().variation_next_at).toBe('')
  expect(variationEvery()).toBe('쉬지 않고 차례대로')
})

it('does nothing while auto variation or variation itself is switched off', async () => {
  setSettings({ variation_auto: false })
  await makeVariations(T0)
  expect(nextVariationRun()).toBeNull()
  expect(variationEvery()).toBe('꺼짐')
  setSettings({ variation_auto: true, image_variation_enabled: false })
  await makeVariations(T0)
  expect(enqueue).not.toHaveBeenCalled()
  expect(getSettings().variation_next_at).toBe('')
})
