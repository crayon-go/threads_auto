import { expect, it, vi } from 'vitest'
import { resolveMediaPlan } from '../src/lib/services/content-generator'
import { setSettings } from '@/lib/settings'

vi.mock('@/lib/services/media-manager', () => ({
  listUsableAssets: () => Array.from({ length: 10 }, (_, i) => ({ id: i + 1, kind: 'image' })),
}))

it('never chooses a carousel automatically, even with plenty of photos', () => {
  setSettings({ media_every_days: 1, media_count: 5 })
  const plans = new Set(Array.from({ length: 200 }, () => resolveMediaPlan('auto')))
  expect([...plans]).toEqual([1])
})
