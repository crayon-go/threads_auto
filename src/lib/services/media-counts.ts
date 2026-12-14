import { getDb } from '@/lib/db'

/**
 * 사진 화면의 기준 (2026-12-14 사용자). 쿠팡 상품 사진은 앱이 따로 쓰므로 뺀다.
 *   inbox    사진 — media/inbox 의 아직 안 올라간 사진
 *   uploaded 업로드 완료 — Threads 에 올라가 media/uploaded 로 옮긴 사진
 */
export const LIBRARY_WHERE = {
  inbox: `deleted_at IS NULL AND category IS NOT 'coupang' AND subject IS NOT 'person' AND status IN ('inbox','reserved','rejected')`,
  uploaded: `deleted_at IS NULL AND category IS NOT 'coupang' AND subject IS NOT 'person' AND status='used'`,
} as const

/** 사이드바의 사진 개수 — 사진·업로드 완료 화면과 같은 기준 */
export type MediaNavCounts = { total: number; uploaded: number }

export function mediaNavCounts(): MediaNavCounts {
  const count = (where: string) => (getDb().prepare(`SELECT COUNT(*) AS n FROM media_assets WHERE ${where}`).get() as { n: number }).n
  return { total: count(LIBRARY_WHERE.inbox), uploaded: count(LIBRARY_WHERE.uploaded) }
}
