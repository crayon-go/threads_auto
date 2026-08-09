/**
 * 토큰 저장·검증·갱신.
 *
 * 토큰은 DB(settings)에 저장한다. 자동 갱신이 .env 파일을 고칠 필요가 없게 하려는 것이다.
 * 저장 전에 항상 /me 를 호출해 실제로 쓸 수 있는 토큰인지 확인한다 —
 * 붙여넣다가 잘린 문자열을 저장해 두고 나중에 게시가 실패하는 상황을 막는다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import {
  ThreadsApiError,
  exchangeForLongLivedToken,
  getProfile,
  refreshToken as apiRefreshToken,
} from '@/lib/clients/threads'
import { optionalEnv } from '@/lib/env'
import { getSettings, setSettings } from '@/lib/settings'
import { tokenStatus } from '@/lib/services/token-status'
import { nowIso, toIso } from '@/lib/time'

const SIXTY_DAYS_SEC = 5_184_000

export type SaveTokenResult =
  | { ok: true; username: string; userId: string; expiresAt: string; exchanged: boolean }
  | { ok: false; error: string }

/**
 * 붙여넣은 토큰을 검증하고 저장한다.
 *
 * User Token Generator 로 받은 토큰은 이미 long-lived(60일)라 교환이 필요 없다.
 * 다만 short-lived 토큰을 붙여넣는 경우도 있어서, APP_SECRET 이 있으면 교환을 한 번 시도한다.
 * 교환은 실패해도 치명적이지 않다 (이미 long-lived 면 실패한다) → 원본 토큰을 그대로 쓴다.
 */
export async function saveToken(rawToken: string): Promise<SaveTokenResult> {
  const token = rawToken.trim()
  if (!token) return { ok: false, error: '토큰을 입력하세요.' }
  if (token.length < 40) {
    return {
      ok: false,
      error: '토큰이 너무 짧습니다. 복사할 때 문자열이 잘리지 않았는지 확인하세요.',
    }
  }
  if (/\s/.test(token)) {
    return { ok: false, error: '토큰에 공백이나 줄바꿈이 섞여 있습니다. 전체를 다시 복사하세요.' }
  }

  // 1) 이 토큰이 실제로 동작하는지 확인 + 계정 정보 확보
  let profile
  try {
    profile = await getProfile(token)
  } catch (e) {
    const msg =
      e instanceof ThreadsApiError
        ? e.isAuthError
          ? '토큰이 유효하지 않거나 이미 만료됐습니다. 새로 발급받아 다시 시도하세요.'
          : `Threads API 오류: ${e.message}`
        : '토큰 검증 중 알 수 없는 오류가 발생했습니다.'
    logWarn('token', '토큰 검증 실패', { error: msg })
    return { ok: false, error: msg }
  }

  // 2) 가능하면 long-lived 로 교환한다 (이미 long-lived 면 실패하므로 무시)
  let finalToken = token
  let expiresIn = SIXTY_DAYS_SEC
  let obtainedAt = nowIso()
  let exchanged = false

  const appSecret = optionalEnv('META_APP_SECRET')
  if (appSecret) {
    try {
      const long = await exchangeForLongLivedToken(token, appSecret)
      finalToken = long.accessToken
      expiresIn = long.expiresIn
      obtainedAt = long.obtainedAt
      exchanged = true
      logInfo('token', 'short-lived 토큰을 60일 토큰으로 교환했습니다')
    } catch {
      // 이미 long-lived 인 경우가 대부분이다. 원본을 그대로 쓴다.
      logInfo('token', '장기 토큰 교환은 건너뜁니다 (이미 장기 토큰으로 판단)')
    }
  }

  const expiresAt = toIso(new Date(new Date(obtainedAt).getTime() + expiresIn * 1000))

  setSettings({
    threads_access_token: finalToken,
    threads_user_id: profile.id,
    threads_username: profile.username ?? '',
    token_obtained_at: obtainedAt,
    token_expires_at: expiresAt,
  })

  logInfo('token', `토큰 저장 완료 (@${profile.username ?? profile.id})`, {
    expiresAt,
    exchanged,
  })

  return {
    ok: true,
    username: profile.username ?? '',
    userId: profile.id,
    expiresAt,
    exchanged,
  }
}

/** OAuth 콜백에서 이미 교환이 끝난 토큰을 저장할 때 쓴다. */
export async function saveExchangedToken(result: {
  accessToken: string
  obtainedAt: string
  expiresAt: string
}): Promise<SaveTokenResult> {
  let profile
  try {
    profile = await getProfile(result.accessToken)
  } catch (e) {
    const msg = e instanceof Error ? e.message : '알 수 없는 오류'
    return { ok: false, error: `토큰은 받았지만 계정 정보를 읽지 못했습니다: ${msg}` }
  }

  setSettings({
    threads_access_token: result.accessToken,
    threads_user_id: profile.id,
    threads_username: profile.username ?? '',
    token_obtained_at: result.obtainedAt,
    token_expires_at: result.expiresAt,
  })
  logInfo('token', `OAuth 토큰 저장 완료 (@${profile.username ?? profile.id})`)
  return {
    ok: true,
    username: profile.username ?? '',
    userId: profile.id,
    expiresAt: result.expiresAt,
    exchanged: true,
  }
}

export type RefreshResult = { ok: true; expiresAt: string } | { ok: false; error: string }

/**
 * 토큰 갱신. 매일 09:00 잡과 설정 화면 버튼이 같은 함수를 쓴다.
 * force=false 면 아직 여유가 많을 때 호출을 아낀다 (갱신은 만료 7일 이내부터 의미가 있다).
 */
export async function refreshTokenNow(force = true): Promise<RefreshResult> {
  const settings = getSettings()
  const status = tokenStatus(settings)

  if (!status.hasToken) return { ok: false, error: '저장된 토큰이 없습니다.' }

  if (status.daysLeft !== null && status.daysLeft <= 0) {
    const msg = '토큰이 이미 만료됐습니다. 만료된 토큰은 갱신할 수 없어 새로 발급받아야 합니다.'
    logError('token', msg)
    return { ok: false, error: msg }
  }

  if (!status.refreshable) {
    return {
      ok: false,
      error: '발급 후 24시간이 지나야 갱신할 수 있습니다. 아직은 갱신이 필요하지 않습니다.',
    }
  }

  if (!force && status.daysLeft !== null && status.daysLeft > 7) {
    return { ok: false, error: `만료까지 ${status.daysLeft}일 남아 갱신을 건너뜁니다.` }
  }

  try {
    const result = await apiRefreshToken(settings.threads_access_token)
    setSettings({
      threads_access_token: result.accessToken,
      token_obtained_at: result.obtainedAt,
      token_expires_at: result.expiresAt,
    })
    return { ok: true, expiresAt: result.expiresAt }
  } catch (e) {
    const msg = e instanceof Error ? e.message : '알 수 없는 오류'
    // 60일 미갱신 시 영구 만료라 갱신 실패는 error 레벨로 남긴다
    logError('token', `토큰 갱신 실패 — 만료되면 복구할 수 없습니다: ${msg}`, { error: e })
    return { ok: false, error: msg }
  }
}

/**
 * 저장된 토큰으로 계정 정보를 다시 읽어 온다.
 *
 * 만료 시각은 건드리지 않는다. Threads 에는 토큰의 실제 만료일을 조회하는 API 가 없어서
 * 여기서 다시 계산하면 "발급 시점을 지금"으로 가정하게 되고, 그러면 곧 죽을 토큰이
 * 60일 남은 것처럼 보인다. 만료일을 모르는 경우에만 60일 뒤로 추정해 채운다.
 */
export async function refreshProfileInfo(): Promise<SaveTokenResult> {
  const settings = getSettings()
  if (!settings.threads_access_token) return { ok: false, error: '저장된 토큰이 없습니다.' }

  let profile
  try {
    profile = await getProfile(settings.threads_access_token)
  } catch (e) {
    const msg =
      e instanceof ThreadsApiError && e.isAuthError
        ? '저장된 토큰이 더 이상 유효하지 않습니다. 새로 발급받아 등록하세요.'
        : e instanceof Error
          ? e.message
          : '알 수 없는 오류'
    return { ok: false, error: msg }
  }

  const patch: Parameters<typeof setSettings>[0] = {
    threads_user_id: profile.id,
    threads_username: profile.username ?? '',
  }
  // 만료일을 아예 모르는 상태만 보정한다 (추정치임을 로그에 남긴다)
  if (!settings.token_expires_at) {
    const obtainedAt = settings.token_obtained_at || nowIso()
    patch.token_obtained_at = obtainedAt
    patch.token_expires_at = toIso(
      new Date(new Date(obtainedAt).getTime() + SIXTY_DAYS_SEC * 1000),
    )
    logWarn('token', '만료일을 몰라 발급 시각 + 60일로 추정했습니다. 실제 만료일과 다를 수 있습니다.')
  }
  setSettings(patch)

  return {
    ok: true,
    username: profile.username ?? '',
    userId: profile.id,
    expiresAt: getSettings().token_expires_at,
    exchanged: false,
  }
}

/** 토큰과 계정 정보를 지운다. */
export function clearToken(): void {
  setSettings({
    threads_access_token: '',
    threads_user_id: '',
    threads_username: '',
    token_obtained_at: '',
    token_expires_at: '',
  })
  logWarn('token', '토큰을 삭제했습니다. 게시가 중단됩니다.')
}
