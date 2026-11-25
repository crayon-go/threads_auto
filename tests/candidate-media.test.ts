import { beforeEach, expect, it, vi } from 'vitest'
import { prepareCandidateMedia } from '../src/lib/services/candidate-media'
const mock = vi.hoisted(() => ({ assets: vi.fn(), capture: vi.fn(), verify: vi.fn(), vision: vi.fn(), resolve: vi.fn() }))
vi.mock('@/lib/services/media-manager', () => ({ listUsableAssets: mock.assets }))
vi.mock('@/lib/media/categories', async () => import('../src/lib/media/categories'))
vi.mock('../src/lib/services/media-integrity', () => ({ captureAssetSnapshot: mock.capture, verifyMediaSnapshot: mock.verify }))
vi.mock('../src/lib/services/content-generator', () => ({ resolveMediaPlan: mock.resolve, visionInputsFor: mock.vision }))
beforeEach(() => {
  mock.assets.mockReset().mockReturnValue([1,2,3].map(id => ({ id, kind: 'image', active_variant_id: id, category: 'cafe' })))
  mock.capture.mockReset().mockImplementation(async id => ({ assetId: id, variantId: id, sourcePath: `source-${id}`, sourceHash: 'a', mediaPath: `final-${id}`, mediaHash: 'b', kind: 'image' }))
  mock.verify.mockReset().mockResolvedValue(undefined)
  mock.vision.mockReset().mockImplementation(async assets => assets.filter((a: { kind: string }) => a.kind === 'image').map((a: { path: string }) => ({ base64: a.path, mediaType: 'image/png' })))
  mock.resolve.mockReset().mockImplementation(plan => plan === 'auto' ? 1 : plan)
})

it('shows final images in an unambiguous slot order and never reuses a photo within a batch', async () => {
  const result = await prepareCandidateMedia(3, 1, () => {})
  expect(new Set(result.materials.flatMap(m => m.snapshots.map(s => s.assetId))).size).toBe(3)
  expect(result.contexts.map(c => c.images)).toEqual([[1],[2],[3]])
  expect(result.images.map(image => image.base64)).toEqual(result.materials.map(m => m.snapshots[0].mediaPath))
  expect(mock.verify).toHaveBeenCalledTimes(3)
})

it('uses text for unfilled automatic slots but reports insufficient explicit photo requests', async () => {
  mock.assets.mockReturnValue([{ id: 1, kind: 'image', active_variant_id: 1, category: null }])
  const result = await prepareCandidateMedia(3, 'auto', () => {})
  expect(result.materials.map(m => m.media)).toEqual([1, 'none', 'none'])
  await expect(prepareCandidateMedia(2, 1, () => {})).rejects.toThrow('첨부가 부족')
})

it('does not provide a plan with images changed during preview preparation', async () => {
  mock.verify.mockRejectedValueOnce(new Error('Synthetic file change'))
  await expect(prepareCandidateMedia(1, 1, () => {})).rejects.toThrow('Synthetic file change')
})

it('picks only photos of the requested subject', async () => {
  mock.assets.mockReturnValue([
    { id: 1, kind: 'image', active_variant_id: 1, category: null, subject: 'person' },
    { id: 2, kind: 'image', active_variant_id: 2, category: null, subject: 'scene' },
    { id: 3, kind: 'image', active_variant_id: 3, category: null, subject: 'person' },
  ])
  const people = await prepareCandidateMedia(2, 1, () => {}, 'person')
  expect(people.materials.flatMap(m => m.snapshots.map(s => s.assetId)).sort()).toEqual([1, 3])
  const scenes = await prepareCandidateMedia(1, 1, () => {}, 'scene')
  expect(scenes.materials[0].snapshots.map(s => s.assetId)).toEqual([2])
  await expect(prepareCandidateMedia(2, 1, () => {}, 'scene')).rejects.toThrow('첨부가 부족')
})

it('fills a carousel with the same category first, then photos from the same place, and tells the planner where they were taken', async () => {
  let n = 0
  vi.spyOn(Math, 'random').mockImplementation(() => (n++) / 100)
  mock.assets.mockReturnValue([
    { id: 1, kind: 'image', active_variant_id: 1, category: 'cafe', region: 'japan' },
    { id: 2, kind: 'image', active_variant_id: 2, category: 'dog', region: 'unknown' },
    { id: 3, kind: 'image', active_variant_id: 3, category: 'food_japanese', region: 'japan' },
    { id: 4, kind: 'image', active_variant_id: 4, category: 'cafe', region: 'kr' },
    { id: 5, kind: 'image', active_variant_id: 5, category: 'hotel_room', region: 'japan' },
  ])
  const result = await prepareCandidateMedia(1, 3, () => {})
  expect(result.materials[0].snapshots.map(s => s.assetId)).toEqual([1, 4, 3])
  expect(result.contexts[0].regions).toEqual(['일본', '국내', '일본'])
  vi.mocked(Math.random).mockRestore()
})

it('uses priority photos first in a candidate batch, earliest marked first (2026-11-25)', async () => {
  mock.assets.mockReturnValue([
    { id: 1, kind: 'image', active_variant_id: 1, category: 'cafe' },
    { id: 2, kind: 'image', active_variant_id: 2, category: 'sky', priority_at: '2026-01-15T11:30:00Z' },
    { id: 3, kind: 'image', active_variant_id: 3, category: 'food' },
    { id: 4, kind: 'image', active_variant_id: 4, category: 'flower', priority_at: '2026-01-15T11:00:00Z' },
  ])
  const result = await prepareCandidateMedia(2, 1, () => {})
  expect(result.materials.map((m) => m.snapshots[0].assetId)).toEqual([4, 2])
})
