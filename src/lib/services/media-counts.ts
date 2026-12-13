import { getDb } from '@/lib/db'

/**
 * 사이드바의 사진 개수 — 사진 화면(/media)과 같은 기준: 지우지 않은, 사람이 올린 사진 (2026-12-13 사용자: 하위 메뉴 없음).
 * 쿠팡 상품 사진과 게시 기록으로만 남은 인물 사진은 뺀다.
 */
export type MediaNavCounts = { total: number }

export function mediaNavCounts(): MediaNavCounts {
  const row = getDb().prepare(`SELECT COUNT(*) AS total FROM media_assets
    WHERE deleted_at IS NULL AND category IS NOT 'coupang' AND subject IS NOT 'person'`).get() as { total: number }
  return { total: row.total }
}
