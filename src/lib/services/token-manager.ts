/** Validate real token metadata; never keep a SQLite transaction open during API calls. */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { debugToken, getProfile, REQUIRED_SCOPES, refreshToken as apiRefreshToken } from '@/lib/clients/threads'
import { getDb } from '@/lib/db'
import { isMockMode } from '@/lib/env'
import { sanitizeText } from '@/lib/redact'
import { getSettings, setSettings, type Settings } from '@/lib/settings'
import { tokenStatus } from '@/lib/services/token-status'
import { preserveRateLimitPause } from '@/lib/api-block'

/** 만료가 이만큼 남으면 자동 갱신한다. 갱신은 60일을 다시 채우는 것이라 너무 일찍 하면 호출만 늘어난다. */
export const AUTO_REFRESH_DAYS = 14

export type SaveTokenResult =
  | { ok: true; username: string; userId: string; expiresAt: string; exchanged: boolean }
  | { ok: false; error: string }

export type RefreshResult = { ok: true; expiresAt: string } | { ok: false; error: string }

const staleError = '새로운 토큰 작업이 시작되어 이전 결과를 저장하지 않았습니다. 현재 상태를 확인하세요.'
const mockError = '모의 모드에서는 실제 토큰 설정을 변경하지 않습니다.'
const settingsReadError = '토큰 설정을 읽지 못했습니다. 잠시 후 다시 시도하세요.'

function readTokenSettings(): Settings {
  try {
    return getSettings({ strict: true })
  } catch {
    // Default revisions are unsafe for CAS; database errors may contain secrets.
    throw new Error(settingsReadError)
  }
}

// Reserve even a rejected save intent so an older response cannot undo the user's latest action.
function reserveIntent(): Settings {
  return getDb().transaction(() => {
    const current = readTokenSettings()
    const token_revision = current.token_revision + 1
    setSettings({ token_revision })
    return { ...current, token_revision }
  }).immediate()
}

function isCurrent(current: Settings, expected: Settings, allowCandidateChange = false): boolean {
  return current.token_revision === expected.token_revision &&
    current.token_credential_revision === expected.token_credential_revision &&
    current.threads_access_token === expected.threads_access_token &&
    current.threads_user_id === expected.threads_user_id &&
    (allowCandidateChange || current.token_refresh_candidate === expected.token_refresh_candidate)
}

function storeIfCurrent(expected: Settings, patch: Partial<Settings>, allowCandidateChange = false): boolean {
  return getDb().transaction(() => {
    const current = readTokenSettings()
    if (!isCurrent(current, expected, allowCandidateChange)) return false
    setSettings({ ...patch,
      ...(patch.api_pause_state === '' ? { api_pause_state: preserveRateLimitPause(current.api_pause_state) } : {}),
      token_revision: current.token_revision + 1,
      token_credential_revision: current.token_credential_revision + 1,
      token_refresh_candidate: '' })
    return true
  }).immediate()
}

async function validateToken(token: string, expectedUserId?: string) {
  const profile = await getProfile(token)
  const metadata = await debugToken(token)
  const expiry = metadata.expiresAt ? Date.parse(metadata.expiresAt) : NaN
  const issued = metadata.issuedAt ? Date.parse(metadata.issuedAt) : NaN
  if (!metadata.isValid || !profile.id || metadata.userId !== profile.id ||
      (expectedUserId && profile.id !== expectedUserId)) {
    throw new Error('토큰이 유효하지 않거나 계정 정보가 일치하지 않습니다.')
  }
  if (!Number.isFinite(expiry) || expiry <= Date.now()) {
    throw new Error('토큰의 실제 만료 시각을 확인할 수 없거나 이미 만료됐습니다. 새 토큰을 발급하세요.')
  }
  if (metadata.issuedAt !== null && (!Number.isFinite(issued) || issued > Date.now() || issued >= expiry)) {
    throw new Error('토큰의 발급 시각이 유효하지 않습니다.')
  }
  if (!REQUIRED_SCOPES.every((scope) => metadata.scopes.includes(scope))) {
    throw new Error('토큰에 필수 권한이 없습니다. 필요한 권한을 모두 승인한 뒤 다시 등록하세요.')
  }
  return {
    threads_access_token: token,
    threads_user_id: profile.id,
    threads_username: profile.username ?? '',
    token_obtained_at: metadata.issuedAt ?? '',
    token_expires_at: metadata.expiresAt!,
  }
}

async function saveValidatedToken(rawToken: string, exchanged: boolean): Promise<SaveTokenResult> {
  if (isMockMode()) return { ok: false, error: mockError }
  const token = rawToken.trim()
  try {
    const expected = reserveIntent()
    if (!token) return { ok: false, error: '토큰을 입력하세요.' }
    if (token.length < 40 || /\s/.test(token)) {
      return { ok: false, error: '토큰이 너무 짧거나 공백이 있습니다. 전체 문자열을 다시 복사하세요.' }
    }
    const patch = await validateToken(token)
    if (!storeIfCurrent(expected, { ...patch, api_pause_state: '', api_blocked_at: '' }, true)) {
      return { ok: false, error: staleError }
    }
    logInfo('token', '검증된 토큰을 저장했습니다', { expiresAt: patch.token_expires_at, exchanged })
    return {
      ok: true, username: patch.threads_username, userId: patch.threads_user_id,
      expiresAt: patch.token_expires_at, exchanged,
    }
  } catch (e) {
    const error = sanitizeText(e instanceof Error ? e.message : '토큰 검증 중 오류가 발생했습니다.', [rawToken, token])
    logWarn('token', '토큰 검증 실패', { error })
    return { ok: false, error }
  }
}

/** Pasted tokens keep their actual lifetime, without speculative long-lived exchange. */
export async function saveToken(rawToken: string): Promise<SaveTokenResult> {
  return saveValidatedToken(rawToken, false)
}

/** OAuth already exchanged the token; verify it instead of trusting callback timestamps. */
export async function saveExchangedToken(result: {
  accessToken: string
  obtainedAt: string
  expiresAt: string
}): Promise<SaveTokenResult> {
  return saveValidatedToken(result.accessToken, true)
}

type RefreshCandidate = { token: string; account: string; credentialRevision: number }

function readCandidate(settings: Settings): RefreshCandidate | null {
  if (!settings.token_refresh_candidate) return null
  try {
    if (settings.token_refresh_candidate.length > 16_384) throw new Error()
    const candidate = JSON.parse(settings.token_refresh_candidate) as RefreshCandidate
    if (candidate && typeof candidate.token === 'string' && candidate.token.length > 0 &&
        candidate.token.length <= 8192 && !/\s/.test(candidate.token) &&
        typeof candidate.account === 'string' && candidate.account.length > 0 && candidate.account.length <= 256 &&
        candidate.account === settings.threads_user_id &&
        Number.isSafeInteger(candidate.credentialRevision) && candidate.credentialRevision >= 0 &&
        candidate.credentialRevision === settings.token_credential_revision) return candidate
  } catch { /* Never expose persisted candidate contents in an error. */ }
  throw new Error('보관된 갱신 토큰의 계정 또는 버전이 유효하지 않습니다. 새 토큰을 등록하세요.')
}

function storeCandidate(expected: Settings, candidate: string): boolean {
  return getDb().transaction(() => {
    const current = readTokenSettings()
    // Preserve an inactive result even if an invalid newer intent superseded activation.
    if (current.token_credential_revision !== expected.token_credential_revision ||
        current.threads_access_token !== expected.threads_access_token ||
        current.threads_user_id !== expected.threads_user_id ||
        current.token_refresh_candidate !== expected.token_refresh_candidate) return false
    setSettings({ token_refresh_candidate: candidate })
    return true
  }).immediate()
}

// Key by credential, not intent: a rejected save may supersede an in-flight validation.
const refreshes = new Map<number, { token: string; userId: string; intent: number; promise: Promise<SaveTokenResult> }>()

function matchingRefresh(settings: Settings) {
  const existing = refreshes.get(settings.token_credential_revision)
  return existing?.token === settings.threads_access_token && existing.userId === settings.threads_user_id
    ? existing : undefined
}

export async function refreshTokenNow(force = true): Promise<RefreshResult> {
  if (isMockMode()) return { ok: false, error: mockError }
  try {
    return await refreshCurrent(readTokenSettings(), force)
  } catch {
    return { ok: false, error: settingsReadError }
  }
}

async function refreshCurrent(settings: Settings, force: boolean): Promise<SaveTokenResult> {
  let candidate: RefreshCandidate | null
  try {
    candidate = readCandidate(settings)
  } catch (e) {
    return { ok: false, error: sanitizeText((e as Error).message) }
  }
  const status = tokenStatus(settings)
  if (!status.hasToken) return { ok: false, error: '저장된 토큰이 없습니다.' }
  if (!candidate && status.expired) return { ok: false, error: '토큰이 이미 만료됐습니다. 새로 발급받아야 합니다.' }
  if (!candidate && !status.refreshable) {
    return { ok: false, error: '실제 만료일과 발급 후 24시간 경과가 확인되어야 갱신할 수 있습니다. 토큰 정보를 확인하세요.' }
  }
  if (!candidate && !force && status.daysLeft !== null && status.daysLeft > AUTO_REFRESH_DAYS) {
    return { ok: false, error: `만료까지 ${status.daysLeft}일 남아 갱신을 건너뜁니다.` }
  }
  if (!settings.threads_user_id) return { ok: false, error: '계정 정보를 먼저 새로고침하세요.' }

  const existing = matchingRefresh(settings)
  if (existing) {
    if (existing.intent === settings.token_revision) return existing.promise
    // Let the older owner settle before resuming the candidate under the fresh intent.
    const result = await existing.promise
    const current = readTokenSettings()
    if (!isCurrent(current, settings, true)) return { ok: false, error: staleError }
    // A failed join is not permission to send another refresh request.
    if (!current.token_refresh_candidate) return result
    return refreshCurrent(current, force)
  }
  const promise = (async (): Promise<SaveTokenResult> => {
    let refreshedToken = candidate?.token ?? ''
    let expected = settings
    try {
      if (!candidate) {
        const result = await apiRefreshToken(settings.threads_access_token)
        refreshedToken = result.accessToken
        const raw = JSON.stringify({ token: refreshedToken, account: settings.threads_user_id,
          credentialRevision: settings.token_credential_revision } satisfies RefreshCandidate)
        expected = { ...settings, token_refresh_candidate: raw }
        readCandidate(expected)
        if (!storeCandidate(settings, raw)) return { ok: false, error: staleError }
      }
      if (!isCurrent(readTokenSettings(), expected)) return { ok: false, error: staleError }
      const patch = await validateToken(refreshedToken, settings.threads_user_id)
      if (!storeIfCurrent(expected, { ...patch, api_pause_state: '', api_blocked_at: '' })) {
        return { ok: false, error: staleError }
      }
      return { ok: true, expiresAt: patch.token_expires_at, username: patch.threads_username,
        userId: patch.threads_user_id, exchanged: false }
    } catch (e) {
      const error = sanitizeText(e instanceof Error ? e.message : '토큰 갱신 중 오류가 발생했습니다.', [settings.threads_access_token, refreshedToken])
      logError('token', '토큰 갱신 실패', { error })
      return { ok: false, error }
    }
  })()
  refreshes.set(settings.token_credential_revision, { token: settings.threads_access_token,
    userId: settings.threads_user_id, intent: settings.token_revision, promise })
  try {
    return await promise
  } finally {
    if (refreshes.get(settings.token_credential_revision)?.promise === promise) refreshes.delete(settings.token_credential_revision)
  }
}

/** Explicit recovery still goes through the client's active rate-cooldown checks. */
export async function refreshProfileInfo(): Promise<SaveTokenResult> {
  if (isMockMode()) return { ok: false, error: mockError }
  try {
    const settings = readTokenSettings()
    if (settings.token_refresh_candidate || matchingRefresh(settings)) return await refreshCurrent(settings, true)
    const expected = reserveIntent()
    if (!expected.threads_access_token) return { ok: false, error: '저장된 토큰이 없습니다.' }
    let patch
    try {
      patch = await validateToken(expected.threads_access_token, expected.threads_user_id)
    } catch (e) {
      const current = readTokenSettings()
      if (!isCurrent(current, expected, true)) return { ok: false, error: staleError }
      if (matchingRefresh(current)) return await refreshCurrent(current, true)
      return { ok: false, error: sanitizeText(e instanceof Error ? e.message : '계정 정보를 읽지 못했습니다.', [expected.threads_access_token]) }
    }
    const current = readTokenSettings()
    // A refresh started during validation owns the replacement, not this old metadata.
    if (isCurrent(current, expected, true) && matchingRefresh(current)) return await refreshCurrent(current, true)
    if (!storeIfCurrent(expected, { ...patch, api_pause_state: '', api_blocked_at: '' })) {
      return { ok: false, error: staleError }
    }
    return {
      ok: true, username: patch.threads_username, userId: patch.threads_user_id,
      expiresAt: patch.token_expires_at, exchanged: false,
    }
  } catch {
    return { ok: false, error: settingsReadError }
  }
}

export function clearToken(): void {
  if (isMockMode()) return
  getDb().transaction(() => {
    const current = readTokenSettings()
    setSettings({
      threads_access_token: '', threads_user_id: '', threads_username: '',
      token_obtained_at: '', token_expires_at: '', token_revision: current.token_revision + 1,
      token_credential_revision: current.token_credential_revision + 1, token_refresh_candidate: '',
      api_blocked_at: '', api_pause_state: preserveRateLimitPause(current.api_pause_state),
    })
  }).immediate()
  logWarn('token', '토큰을 삭제했습니다. 게시가 중단됩니다.')
}
