import { getSettings } from '@/lib/settings'

/**
 * 글에 알아서 붙일 수 있는 사진인가 — 페르소나를 바꾼 뒤(persona_since) 올린 인물없음 사진만 (2026-12-13 대개편).
 * 그 전 사진은 승무원 인물·여성 일상 사진이라 새 아빠 페르소나 글에 붙지 않게 한다. 사진 메뉴에서 직접 고른 글은 이 제한이 없다.
 */
export function freshScene(asset: { subject: string | null; created_at: string }, since = getSettings().persona_since): boolean {
  if (!since) return true
  if (asset.subject !== 'scene') return false
  const at = Date.parse(asset.created_at.includes('T') ? asset.created_at : `${asset.created_at.replace(' ', 'T')}Z`)
  return !Number.isNaN(at) && at >= Date.parse(since)
}
