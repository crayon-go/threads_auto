import { getDb } from '@/lib/db'

/**
 * 사이드바의 미디어 개수. 하위 메뉴는 미디어 화면의 탭과 같은 기준으로 센다.
 * 미디어 전체는 보관한 사진까지 더한다 — 보관도 미디어 아래 메뉴다. 게시에 쓴 사진(메시지 → 사용한 이미지)과 삭제함은 뺀다.
 */
export type MediaNavCounts = { total: number; scene: number; person: number; blocked: number; aside: number; archived: number }

export function mediaNavCounts(): MediaNavCounts {
  const row = getDb().prepare(`SELECT
      SUM(lib OR (deleted_at IS NULL AND set_aside_at IS NOT NULL)) AS total,
      SUM(lib AND screen_state IS NOT 'blocked' AND subject='scene') AS scene,
      SUM(lib AND screen_state IS NOT 'blocked' AND subject='person') AS person,
      SUM(lib AND screen_state='blocked') AS blocked,
      SUM(deleted_at IS NULL AND set_aside_at IS NOT NULL) AS aside,
      SUM(deleted_at IS NOT NULL) AS archived
    FROM (SELECT *, (deleted_at IS NULL AND set_aside_at IS NULL AND status IN ('inbox','reserved','missing','rejected')) AS lib FROM media_assets
      WHERE category IS NOT 'coupang')`)
    .get() as Record<keyof MediaNavCounts, number | null>
  return {
    total: row.total ?? 0, scene: row.scene ?? 0, person: row.person ?? 0,
    blocked: row.blocked ?? 0, aside: row.aside ?? 0, archived: row.archived ?? 0,
  }
}
