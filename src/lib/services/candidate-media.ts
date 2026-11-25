import { listUsableAssets } from '@/lib/services/media-manager'
import { priorityFirst } from '@/lib/services/media-priority'
import { captureAssetSnapshot, verifyMediaSnapshot, type MediaSnapshot } from './media-integrity'
import { resolveMediaPlan, visionInputsFor, type MediaPlan } from './content-generator'
import type { ImageInput } from '@/lib/clients/claude'
import { categoryGroupOf, regionLabel } from '@/lib/media/categories'

/** regions: 사진마다 찍은 곳 (모르면 null) — "시드니에서" 같은 주제를 잡을 수 있게 기획에 넘긴다 */
export type TopicMediaContext = { slot: number; kind: 'image' | 'video' | 'none'; images: number[]; categories: (string | null)[]; regions?: (string | null)[] }
export type PreparedTopicMedia = { media: Exclude<MediaPlan, 'auto'>; snapshots: MediaSnapshot[] }

/** Choose once, show the exact final images to the planner, and pin their identity for writing. */
export async function prepareCandidateMedia(count: number, requested: MediaPlan, assertActive: () => void, subject?: 'person' | 'scene') {
  const materials: PreparedTopicMedia[] = []
  const contexts: TopicMediaContext[] = []
  const images: ImageInput[] = []
  if (requested === 'none') return { materials: Array.from({ length: count }, () => ({ media: 'none' as const, snapshots: [] })), contexts, images }
  // 우선 사진부터 (2026-11-25 사용자), 나머지는 무작위
  const pool = priorityFirst(listUsableAssets().filter(asset => asset.kind === 'video' || (asset.active_variant_id !== null && (!subject || asset.subject === subject)))
    .map(asset => ({ asset, order: Math.random() })).sort((a, b) => a.order - b.order).map(item => item.asset))
  const selected = new Set<number>()
  for (let index = 0; index < count; index++) {
    assertActive()
    let plan = resolveMediaPlan(requested)
    const available = pool.filter(asset => !selected.has(asset.id) && asset.kind === (plan === 'video' ? 'video' : 'image'))
    let need = plan === 'none' ? 0 : plan === 'video' ? 1 : plan
    if (available.length < need) {
      if (requested !== 'auto') throw new Error(`주제 ${index + 1}에 쓸 게시용 첨부가 부족합니다. 검사·최종 사진 준비 상태를 확인하세요.`)
      need = Math.min(need, available.length)
      plan = need === 0 ? 'none' : plan === 'video' ? 'video' : need as 1 | 2 | 3
    }
    // Prefer related images within a carousel instead of unrelated subjects.
    // 같은 카테고리·같은 지역 → 같은 카테고리 → 같은 지역(시드니 숙소·음식·거리) → 같은 상위 그룹 → 나머지 (2026-11-14)
    const first = available[0]
    const region = first?.region && first.region !== 'unknown' ? first.region : null
    const group = categoryGroupOf(first?.category ?? null)?.key ?? null
    const rank = (a: (typeof available)[number]) => {
      const sameCat = Boolean(first?.category) && a.category === first.category
      const sameRegion = region !== null && a.region === region
      return sameCat && sameRegion ? 0 : sameCat ? 1 : sameRegion ? 2 : group && categoryGroupOf(a.category)?.key === group ? 3 : 4
    }
    const ordered = first ? available.map((a, i) => ({ a, i, r: rank(a) })).sort((x, y) => x.r - y.r || x.i - y.i).map(x => x.a) : available
    const chosen = ordered.slice(0, need)
    const snapshots: MediaSnapshot[] = []
    for (const asset of chosen) {
      assertActive()
      snapshots.push(await captureAssetSnapshot(asset.id))
      selected.add(asset.id)
    }
    const visual = await visionInputsFor(snapshots.map(s => ({ path: s.mediaPath, kind: s.kind })), assertActive)
    const positions = visual.map((_, i) => images.length + i + 1)
    images.push(...visual)
    materials.push({ media: plan, snapshots })
    contexts.push({ slot: index + 1, kind: need === 0 ? 'none' : plan === 'video' ? 'video' : 'image', images: positions, categories: chosen.map(a => a.category), regions: chosen.map(a => regionLabel(a.region ?? null)) })
  }
  for (const material of materials) for (const snapshot of material.snapshots) {
    assertActive()
    await verifyMediaSnapshot(snapshot, undefined, true)
  }
  assertActive()
  return { materials, contexts: contexts.some(context => context.kind !== 'none') ? contexts : [], images }
}
