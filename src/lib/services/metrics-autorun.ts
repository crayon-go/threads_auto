/**
 * 지표 수집을 스케줄러와 따로 돌린다 (2026-11-09 검토: 스케줄러를 꺼 둔 동안 8월 이후 스냅샷이 7개뿐이라
 * 팔로워·조회 추이를 볼 수 없었다). 토큰 자동 갱신처럼 앱이 켜져 있으면 30분마다 깨어나, 마지막 시도에서
 * 6시간이 지났을 때만 모은다. 스케줄러의 지표 잡도 같은 함수를 불러 두 번 모으지 않는다.
 */
import { hasToken } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { apiPause } from '@/lib/api-block'
import { collectMetrics, latestSnapshot } from '@/lib/services/metrics-collector'
import { parseDbTime } from '@/lib/time'

const DUE_MS = 6 * 3_600_000 - 10 * 60_000
const CHECK_MS = 30 * 60_000
const FIRST_CHECK_MS = 2 * 60_000

declare global {
  var __threadsAutoMetrics: { timer: ReturnType<typeof setInterval>; lastAttemptAt: number } | undefined
}

export async function collectMetricsIfDue(now = Date.now()): Promise<boolean> {
  if ((!hasToken() && !isMockMode()) || apiPause('insights')) return false
  const state = globalThis.__threadsAutoMetrics
  // 실패가 이어져도 30분마다 다시 부르지 않게 — 마지막 '시도' 시각도 본다
  if (state && now - state.lastAttemptAt < DUE_MS) return false
  const last = parseDbTime(latestSnapshot()?.taken_at)?.getTime()
  if (last !== undefined && now - last < DUE_MS) return false
  if (state) state.lastAttemptAt = now
  await collectMetrics()
  return true
}

export function startMetricsAutoCollect(): void {
  if (globalThis.__threadsAutoMetrics) return
  const run = () => void collectMetricsIfDue().catch(() => { /* collectMetrics 가 이미 로그를 남긴다 */ })
  const timer = setInterval(run, CHECK_MS)
  timer.unref?.()
  globalThis.__threadsAutoMetrics = { timer, lastAttemptAt: 0 }
  setTimeout(run, FIRST_CHECK_MS).unref?.()
}
