/**
 * Threads 토큰 자동 갱신 — 스케줄러와 상관없이 앱이 켜져 있으면 돈다.
 *
 * 전에는 스케줄러의 매일 09:00 잡에만 있어서, 스케줄러를 꺼 둔 채로 쓰는 지금은 한 번도 돌지 않았다
 * (만료 D-2 까지 사람이 직접 눌러야 했다). 사용자 요청: "내가 신경 안 쓰도록 14일 내로 오면 알아서 갱신".
 * 켜질 때 한 번, 그 뒤 6시간마다 확인해 만료 14일 이내면 갱신한다. 갱신은 Meta 공식 refresh_access_token 이고
 * 60일을 다시 채울 뿐 계정에는 아무것도 올리지 않는다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { apiPause } from '@/lib/api-block'
import { isMockMode } from '@/lib/env'
import { refreshTokenNow } from '@/lib/services/token-manager'
import { getSettings, hasToken } from '@/lib/settings'
import { formatSeoul } from '@/lib/time'

export const AUTO_REFRESH_CHECK_MS = 6 * 60 * 60_000
const FIRST_CHECK_MS = 60_000

declare global {
  var __threadsAutoTokenRefresh: { timer: ReturnType<typeof setInterval>; lastCheckAt: string | null; nextCheckAt: string } | undefined
}

/** 만료가 가까우면 토큰을 갱신한다. 아직 멀면 refreshTokenNow 가 호출 없이 건너뛴다. */
export async function refreshTokenIfNeeded(): Promise<void> {
  if (!hasToken()) return
  // 차단 중에는 refresh_access_token 자체가 같은 오류로 막힌다 (실측 확인). 호출하면
  // "토큰 갱신 실패" 라는 오해를 부르는 error 로그만 쌓인다.
  const pause = apiPause('profile')
  if (pause && (pause.reason === 'rate_limit' || !getSettings().token_refresh_candidate)) {
    logWarn('scheduler', 'API 요청 중단 상태라 자동 토큰 갱신을 건너뜁니다')
    return
  }
  const result = await refreshTokenNow(false)
  if (result.ok) {
    logInfo('scheduler', `토큰을 자동 갱신했습니다 — 만료 ${formatSeoul(result.expiresAt)}`)
  }
  // ok:false 는 "아직 갱신할 필요 없음" 이 대부분이고, 실제 실패는 이미 기록돼 있다
}

async function check() {
  const state = globalThis.__threadsAutoTokenRefresh
  if (state) {
    state.lastCheckAt = new Date().toISOString()
    state.nextCheckAt = new Date(Date.now() + AUTO_REFRESH_CHECK_MS).toISOString()
  }
  try {
    await refreshTokenIfNeeded()
  } catch (e) {
    logWarn('scheduler', '자동 토큰 갱신 확인 실패', { error: e instanceof Error ? e.message : String(e) })
  }
}

/** 부팅 때 한 번 부른다. HMR 로 다시 불려도 타이머는 하나만 둔다. */
export function startTokenAutoRefresh(): void {
  if (globalThis.__threadsAutoTokenRefresh || isMockMode()) return
  const timer = setInterval(() => void check(), AUTO_REFRESH_CHECK_MS)
  timer.unref?.()
  globalThis.__threadsAutoTokenRefresh = { timer, lastCheckAt: null, nextCheckAt: new Date(Date.now() + FIRST_CHECK_MS).toISOString() }
  setTimeout(() => void check(), FIRST_CHECK_MS).unref?.()
}

/** 설정 화면용 — 자동 확인이 돌고 있는지, 마지막·다음 확인 시각. */
export function tokenAutoRefreshState(): { running: boolean; lastCheckAt: string | null; nextCheckAt: string | null } {
  const s = globalThis.__threadsAutoTokenRefresh
  return s ? { running: true, lastCheckAt: s.lastCheckAt, nextCheckAt: s.nextCheckAt } : { running: false, lastCheckAt: null, nextCheckAt: null }
}
