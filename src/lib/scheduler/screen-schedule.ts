/** 사진 자동 검사 시각 — 미디어 화면과 스케줄러가 같이 쓴다 (무거운 jobs.ts 를 화면이 끌어오지 않게 따로 둔다) */
import { getSettings } from '@/lib/settings'
import { seoulDateKey, seoulParts, seoulToUtc } from '@/lib/time'

/** 'HH:MM' → 그날 0시부터 분. 형식이 틀리면 기본 03:40 */
export function screenMinute(time: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(time)
  const h = m ? Number(m[1]) : 3
  const min = m ? Number(m[2]) : 40
  return h < 24 && min < 60 ? h * 60 + min : 3 * 60 + 40
}

/** 사진 자동 검사 다음 실행 시각 (화면 표시용) */
export function nextScreenRun(now = new Date()): Date {
  const settings = getSettings()
  const minute = screenMinute(settings.media_screen_time)
  const today = seoulDateKey(now)
  const local = seoulParts(now)
  const doneToday = settings.media_screen_last_date === today
  if (!doneToday && local.hour * 60 + local.minute >= minute) return now
  const at = seoulToUtc(today, Math.floor(minute / 60), minute % 60)
  return doneToday || at.getTime() <= now.getTime() ? new Date(at.getTime() + 86_400_000) : at
}
