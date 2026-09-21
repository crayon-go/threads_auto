/** 호출 대기 시간과 인증·접근 차단을 별도로 보존하고, 모든 작업이 같은 상태를 확인한다. */
import { getSetting, getSettings, setSetting } from '@/lib/settings'
import { getDb } from '@/lib/db'
import { createHash } from 'node:crypto'
import { nowIso, formatSeoul } from '@/lib/time'

/** 차단이 관측된 시각. 차단 상태가 아니면 null. */
export function apiBlockedAt(): string | null {
  try {
    return getSetting('api_blocked_at') || null
  } catch {
    return null
  }
}

export function isApiBlocked(): boolean {
  return apiBlockedAt() !== null
}

export type ApiScope = 'publish' | 'replies' | 'insights' | 'profile' | 'read'
export type ApiPauseReason = 'rate_limit' | 'auth' | 'access' | 'permission' | 'transient'
export type ApiPause = { reason: ApiPauseReason; until: string | null; message: string }
export type ApiCredential = { token: string; revision: number }
type PauseState = { tokenHash: string; pauses: Partial<Record<ApiScope | 'account' | 'cooldown', ApiPause>> }

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

function parsePauseState(raw: string): PauseState {
  try {
    const value = JSON.parse(raw) as PauseState
    if (value && typeof value.tokenHash === 'string' && value.pauses && typeof value.pauses === 'object') return value
  } catch { /* No recorded pauses yet. */ }
  return { tokenHash: '', pauses: {} }
}

function active(pause: ApiPause | undefined): pause is ApiPause {
  return Boolean(pause && typeof pause.message === 'string' &&
    ['rate_limit', 'auth', 'access', 'permission', 'transient'].includes(pause.reason) &&
    (pause.until === null || Date.parse(pause.until) > Date.now()))
}

/** Probes may check repaired credentials, but never bypass an active rate cooldown. */
export function requestPause(credential: ApiCredential, scope: ApiScope, probe = false): ApiPause | null {
  const settings = getSettings()
  const state = parsePauseState(settings.api_pause_state)
  const cooldown = state.pauses.cooldown
  const account = state.pauses.account
  if (active(cooldown) && cooldown.reason === 'rate_limit') return cooldown
  if (credential.token !== settings.threads_access_token) return null
  if (state.tokenHash === tokenHash(credential.token)) {
    if (active(account) && !(probe && ['auth', 'access'].includes(account.reason))) return account
    if (active(cooldown)) return cooldown
    const scoped = state.pauses[scope]
    if (active(scoped) && !probe) return scoped
  }
  if (settings.api_blocked_at && !probe) return {
    reason: 'access', until: null,
    message: 'Meta API 접근 차단이 기록돼 있습니다. 앱 상태 확인 후 설정에서 계정 정보를 새로고침하세요.',
  }
  return null
}

/** Only the credential revision that received the error may update account state. */
export function recordApiPause(credential: ApiCredential, scope: ApiScope, reason: ApiPauseReason, delayMs?: number): void {
  getDb().transaction(() => {
    const settings = getSettings()
    if (settings.token_credential_revision !== credential.revision ||
        (reason !== 'rate_limit' && settings.threads_access_token !== credential.token)) return
    const state = parsePauseState(settings.api_pause_state)
    const hash = tokenHash(settings.threads_access_token)
    const pauses = state.tokenHash === hash ? state.pauses : {}
    const until = reason === 'rate_limit' || reason === 'transient'
      ? new Date(Date.now() + (delayMs ?? (reason === 'rate_limit' ? 300_000 : 30_000))).toISOString() : null
    const message = {
      rate_limit: `API 호출 제한으로 ${formatSeoul(until)}(한국 시간)까지 요청을 쉽니다. 버튼을 반복해서 누르지 않아도 됩니다.`,
      transient: 'API 연결이 불안정해 잠시 요청을 쉽니다. 잠시 후 다시 시도합니다.',
      auth: '토큰 인증에 실패해 요청을 중단했습니다. 설정에서 토큰 정보를 확인하세요.',
      access: 'Meta API 접근이 차단돼 요청을 중단했습니다. 앱 상태 확인 후 계정 정보를 새로고침하세요.',
      permission: '이 기능에 필요한 권한이 없어 요청을 중단했습니다. 권한 확인 후 계정 정보를 새로고침하세요.',
    }[reason]
    const key = reason === 'permission' ? scope : ['rate_limit', 'transient'].includes(reason) ? 'cooldown' : 'account'
    const previous = pauses[key]
    // An in-flight success/error must not shorten a previously observed cooldown.
    if (active(previous) && previous.reason === 'rate_limit' &&
        (reason !== 'rate_limit' || Date.parse(previous.until!) >= Date.parse(until!))) return
    if (key === 'account' && active(previous) && previous.reason === 'access' && reason === 'auth') return
    pauses[key] = { reason, until, message }
    setSetting('api_pause_state', JSON.stringify({ tokenHash: hash, pauses }))
    if (reason === 'access' && !settings.api_blocked_at) setSetting('api_blocked_at', nowIso())
  }).immediate()
}

/** Successful token validation may clear errors, not a still-active provider cooldown. */
export function preserveRateLimitPause(raw: string): string {
  const state = parsePauseState(raw)
  const cooldown = state.pauses.cooldown
  return active(cooldown) && cooldown.reason === 'rate_limit'
    ? JSON.stringify({ tokenHash: state.tokenHash, pauses: { cooldown } }) : ''
}

export function apiPause(scope?: ApiScope): ApiPause | null {
  const settings = getSettings()
  const credential = { token: settings.threads_access_token, revision: settings.token_credential_revision }
  if (scope) return requestPause(credential, scope)
  for (const kind of ['publish', 'replies', 'insights', 'profile', 'read'] as const) {
    const pause = requestPause(credential, kind)
    if (pause) return pause
  }
  return null
}
