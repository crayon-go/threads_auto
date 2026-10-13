import { seoulParts, TZ } from '@/lib/time'

/** Open-ended ideas, not entries in a fixed topic catalog. */
export type TopicBrief = { subject: string; premise: string; approach: string }

export function topicCalendar(at: Date): string {
  const time = seoulParts(at)
  const weekday = new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, weekday: 'long' }).format(at)
  const season = time.month >= 3 && time.month <= 5 ? '봄' : time.month >= 6 && time.month <= 8 ? '여름'
    : time.month >= 9 && time.month <= 11 ? '가을' : '겨울'
  const period = time.hour < 6 ? '새벽' : time.hour < 12 ? '오전' : time.hour < 18 ? '오후' : time.hour < 22 ? '저녁' : '밤'
  return `${time.date} ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')} (${weekday}, ${period}, 한국 달력상 ${season})`
}
