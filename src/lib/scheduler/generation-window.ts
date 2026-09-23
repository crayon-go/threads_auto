import { parseDbTime } from '@/lib/time'

export const GENERATION_WINDOW = { leadMinutes: 30, staleMinutes: 120, maxAttempts: 3 } as const

export function generationSlotTiming(scheduledAt: string | null, now = Date.now()): 'invalid' | 'stale' | 'future' | 'ready' {
  const scheduled = parseDbTime(scheduledAt)?.getTime()
  if (scheduled === undefined || !Number.isFinite(now)) return 'invalid'
  if (scheduled < now - GENERATION_WINDOW.staleMinutes * 60_000) return 'stale'
  if (scheduled > now + GENERATION_WINDOW.leadMinutes * 60_000) return 'future'
  return 'ready'
}
