/**
 * 댓글 자동화 설정을 읽는다 (서버 전용). 값은 설정 화면 → 댓글 자동화에서 바꾼다.
 * 클라이언트 컴포넌트는 이 파일을 쓰지 말고 서버가 넘긴 값을 받는다.
 */
import { getSettings } from '@/lib/settings'
import { DEFAULT_SETTINGS } from '@/lib/default-settings'

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback

/** '지금 확인' 이 댓글을 가져오는 기간 (게시 후 일수). 이보다 오래된 글은 글별 확인으로만 가져온다. */
export function replyLookbackDays(): number {
  return clamp(getSettings().reply_lookback_days, 1, 60, DEFAULT_SETTINGS.reply_lookback_days)
}

/** 답글 사이 쉬는 시간 [최소, 최대] (ms). */
export function replyGapMs(): [number, number] {
  const s = getSettings()
  const min = clamp(s.reply_gap_min_minutes, 1, 30, DEFAULT_SETTINGS.reply_gap_min_minutes)
  const max = clamp(s.reply_gap_max_minutes, 1, 30, DEFAULT_SETTINGS.reply_gap_max_minutes)
  return [Math.min(min, max) * 60_000, Math.max(min, max) * 60_000]
}

/**
 * 확인 한 번에 자동으로 만드는 초안의 안전 상한. 평소에는 새 댓글 전부를 만든다 (2026-11-08 사용자:
 * "24개면 24개 다 처리하면 되지"). 글 하나가 크게 퍼져 댓글이 수백 개 쌓이는 날 비용이 한 번에 터지지 않게만 막는다.
 */
export const AUTO_DRAFT_SAFETY_CAP = 100

/** 수집 뒤 자동으로 할 일. draft 가 꺼져 있으면 publish 는 의미가 없다. */
export function replyAutomation(): { draft: boolean; publish: boolean } {
  const s = getSettings()
  return {
    draft: s.reply_auto_draft,
    publish: s.reply_auto_draft && s.reply_auto_publish,
  }
}
