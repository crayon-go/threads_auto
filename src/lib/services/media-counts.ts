import { getDb } from '@/lib/db'

/** 사이드바의 미디어 개수. 미디어 화면의 탭과 같은 기준으로 센다 (게시에 쓴 사진은 메시지 → 사용한 이미지라 뺀다). */
export type MediaNavCounts = { total: number; scene: number; person: number; blocked: number; aside: number; archived: number }

export function mediaNavCounts(): MediaNavCounts {
  const row = getDb().prepare(`SELECT
      SUM(lib) AS total,
      SUM(lib AND screen_state IS NOT 'blocked' AND subject='scene') AS scene,
      SUM(lib AND screen_state IS NOT 'blocked' AND subject='person') AS person,
      SUM(lib AND screen_state='blocked') AS blocked,
      SUM(deleted_at IS NULL AND set_aside_at IS NOT NULL) AS aside,
      SUM(deleted_at IS NOT NULL) AS archived
    FROM (SELECT *, (deleted_at IS NULL AND set_aside_at IS NULL AND status IN ('inbox','reserved','missing','rejected')) AS lib FROM media_assets)`)
    .get() as Record<keyof MediaNavCounts, number | null>
  return {
    total: row.total ?? 0, scene: row.scene ?? 0, person: row.person ?? 0,
    blocked: row.blocked ?? 0, aside: row.aside ?? 0, archived: row.archived ?? 0,
  }
}
