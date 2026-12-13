import type { Settings } from '@/lib/default-settings'

/**
 * 하루 본글 수 — 일상글(posts_per_day_*)과 쿠팡글(coupang_*)을 따로 센다 (2026-12-13 대개편 사용자:
 * "하루에 쿠팡글 10건을 기본으로 올리고 그 사이사이에 일상글"). 예전에는 하루 글 수 안에 쿠팡글이 들어 있었다.
 */
export const MAX_COUPANG_PER_DAY = 15

/** 하루에 놓는 쿠팡글 수 — 'N일에 M개' 를 하루 몫으로 올림 (끄면 0) */
export function coupangPerDay(s: Pick<Settings, 'coupang_every_days' | 'coupang_count'>): number {
  if (!(s.coupang_every_days >= 1) || !(s.coupang_count >= 1)) return 0
  return Math.ceil(s.coupang_count / s.coupang_every_days)
}

/** 하루 본글 상한 — 일상글 최대 + 쿠팡글 하루 몫 */
export function feedDailyMax(s: Pick<Settings, 'posts_per_day_max' | 'coupang_every_days' | 'coupang_count'>): number {
  return s.posts_per_day_max + coupangPerDay(s)
}
