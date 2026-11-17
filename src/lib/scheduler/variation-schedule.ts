/** 사진 자동 변형 시각 — 미디어 화면과 스케줄러가 같이 쓴다 (무거운 jobs.ts 를 화면이 끌어오지 않게 따로 둔다) */
import { getSettings } from '@/lib/settings'
import { parseDbTime } from '@/lib/time'

/** 자동 변형 간격 범위 (분) — 미디어 메뉴에서 정한다. 기본 11~15분 (2026-11-16 사용자: 13분 ±2분) */
export const VARIATION_GAP_LIMITS = { min: 1, max: 240 } as const

export function gapMinutes(settings: { variation_gap_min: number; variation_gap_max: number }): { min: number; max: number } {
  const clamp = (n: number) => Math.min(VARIATION_GAP_LIMITS.max, Math.max(VARIATION_GAP_LIMITS.min, Math.round(Number(n) || 0)))
  const lo = clamp(settings.variation_gap_min)
  const hi = clamp(settings.variation_gap_max)
  return lo <= hi ? { min: lo, max: hi } : { min: hi, max: lo }
}

/** 다음 변형까지의 간격 (ms). 정한 범위(분) 안에서 초 단위로 고른다 — 11~15분이면 11분 0초 ~ 15분 0초 */
export function nextVariationGapMs(
  gap: { min: number; max: number } = gapMinutes(getSettings()),
  random: () => number = Math.random,
): number {
  const min = gap.min * 60
  const max = gap.max * 60
  return (min + Math.floor(random() * (max - min + 1))) * 1000
}

/** 다음 자동 변형 시각 (화면 표시용). 꺼져 있으면 null, 쉬지 않고 모드거나 정해진 시각이 지났으면 지금 */
export function nextVariationRun(now = new Date()): Date | null {
  const settings = getSettings()
  if (!settings.variation_auto || !settings.image_variation_enabled) return null
  if (settings.variation_continuous) return now
  const due = parseDbTime(settings.variation_next_at)
  return due && due.getTime() > now.getTime() ? due : now
}

/** 화면에 보여 줄 자동 변형 주기 */
export function variationEvery(): string {
  const settings = getSettings()
  if (!settings.variation_auto) return '꺼짐'
  if (settings.variation_continuous) return '쉬지 않고 차례대로'
  const { min, max } = gapMinutes(settings)
  return min === max ? `${min}분마다` : `${min}~${max}분마다`
}
