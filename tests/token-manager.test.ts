import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearToken, refreshProfileInfo, refreshTokenNow, saveExchangedToken, saveToken } from '../src/lib/services/token-manager'
import { getSettings, setSettings } from '../src/lib/settings'
import { db } from './setup'

const fake = vi.hoisted(() => ({
  mockMode: vi.fn(() => false),
  profile: vi.fn<() => Promise<{ id: string; username: string }>>(),
  debug: vi.fn<() => Promise<{ isValid: boolean; userId: string; expiresAt: string | null; issuedAt: string | null; scopes: string[] }>>(),
  refresh: vi.fn<() => Promise<{ accessToken: string; obtainedAt: string; expiresAt: string }>>(),
  exchange: vi.fn(),
  sanitize: vi.fn((value: string, secrets: string[] = []) => {
    for (const secret of secrets) if (secret) value = value.split(secret).join('[REDACTED]')
    return value
  }),
}))

vi.mock('@/lib/env', () => ({ isMockMode: fake.mockMode }))
vi.mock('@/lib/clients/threads', () => ({
  getProfile: fake.profile, debugToken: fake.debug, refreshToken: fake.refresh,
  exchangeForLongLivedToken: fake.exchange, REQUIRED_SCOPES: ['threads_basic', 'threads_content_publish'],
}))
vi.mock('@/lib/redact', () => ({ sanitizeText: fake.sanitize }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const OLD = 'synthetic-old-token-'.repeat(3)
const NEW = 'synthetic-new-token-'.repeat(3)
const OTHER = 'synthetic-other-token-'.repeat(3)
const expiry = '2026-01-16T00:00:00.000Z'
const issued = '2026-01-10T12:00:00.000Z'
const metadata = { isValid: true, userId: 'user-1', expiresAt: expiry, issuedAt: issued, scopes: ['threads_basic', 'threads_content_publish'] }
const refreshed = { accessToken: NEW, obtainedAt: '2026-01-15T12:00:00.000Z', expiresAt: '2026-03-16T12:00:00.000Z' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

function unchangedExceptRevision(before: ReturnType<typeof getSettings>) {
  expect(getSettings()).toEqual({ ...before, token_revision: getSettings().token_revision })
}

function pendingCandidate(before: ReturnType<typeof getSettings>) {
  expect(getSettings()).toEqual({ ...before, token_refresh_candidate: expect.any(String) })
  expect(JSON.parse(getSettings().token_refresh_candidate)).toEqual({
    token: NEW, account: 'user-1', credentialRevision: before.token_credential_revision,
  })
}

beforeEach(() => {
  fake.mockMode.mockReturnValue(false)
  fake.profile.mockReset().mockImplementation(async () => {
    expect(db.inTransaction).toBe(false)
    return { id: 'user-1', username: 'synthetic-user' }
  })
  fake.debug.mockReset().mockImplementation(async () => {
    expect(db.inTransaction).toBe(false)
    return { ...metadata }
  })
  fake.refresh.mockReset().mockImplementation(async () => {
    expect(db.inTransaction).toBe(false)
    return refreshed
  })
  setSettings({ threads_access_token: OLD, threads_user_id: 'user-1', threads_username: 'old',
    token_obtained_at: issued, token_expires_at: expiry, token_revision: 0,
    token_credential_revision: 0, token_refresh_candidate: '',
    api_pause_state: 'synthetic-pause', api_blocked_at: issued })
})

describe('verified metadata', () => {
  it('stores pasted expiry and issued time without blindly exchanging; resets pause', async () => {
    expect(await saveToken(NEW)).toMatchObject({ ok: true, expiresAt: expiry, exchanged: false })
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_expires_at: expiry,
      token_obtained_at: issued, api_pause_state: '', api_blocked_at: '' })
    expect(fake.exchange).not.toHaveBeenCalled()
    expect(fake.profile).toHaveBeenCalledWith(NEW)
    expect(fake.debug).toHaveBeenCalledWith(NEW)
  })

  it('verifies OAuth tokens and ignores assumed callback dates', async () => {
    expect(await saveExchangedToken(refreshed)).toMatchObject({ ok: true, expiresAt: expiry, exchanged: true })
    expect(getSettings().token_obtained_at).toBe(issued)
  })

  it.each([
    { isValid: false }, { expiresAt: null }, { expiresAt: 'invalid' },
    { expiresAt: '2026-01-15T12:00:00.000Z' }, { issuedAt: 'invalid' },
    { issuedAt: '2026-01-16T12:00:00.000Z' }, { userId: 'other-account' }, { scopes: [] },
  ])('preserves credentials and pause for invalid metadata %j', async (patch) => {
    fake.debug.mockResolvedValue({ ...metadata, ...patch })
    const before = getSettings()
    expect(await saveToken(NEW)).toMatchObject({ ok: false })
    unchangedExceptRevision(before)
    expect(getSettings().token_revision).toBeGreaterThan(before.token_revision)
  })

  it('stores unknown age honestly and refuses refresh', async () => {
    fake.debug.mockResolvedValue({ ...metadata, issuedAt: null })
    expect(await saveToken(NEW)).toMatchObject({ ok: true })
    expect(getSettings().token_obtained_at).toBe('')
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    expect(fake.refresh).not.toHaveBeenCalled()
  })

  it('replaces stored estimates with actual metadata on explicit profile recovery', async () => {
    setSettings({ token_expires_at: refreshed.expiresAt })
    expect(await refreshProfileInfo()).toMatchObject({ ok: true, expiresAt: expiry })
    expect(getSettings()).toMatchObject({ token_expires_at: expiry, token_obtained_at: issued, api_pause_state: '', api_blocked_at: '' })
  })

  it.each([{ scopes: [] }, { expiresAt: null }, { userId: 'different' }])('does not clear pause on invalid recovery %j', async (patch) => {
    fake.debug.mockResolvedValue({ ...metadata, ...patch })
    const before = getSettings()
    expect(await refreshProfileInfo()).toMatchObject({ ok: false })
    unchangedExceptRevision(before)
  })

  it('respects client cooldown rejection without clearing pause', async () => {
    fake.profile.mockRejectedValue(new Error('Synthetic active rate cooldown'))
    const before = getSettings()
    expect(await refreshProfileInfo()).toMatchObject({ ok: false })
    unchangedExceptRevision(before)
    expect(fake.debug).not.toHaveBeenCalled()
  })

  it('refreshes during the last 24 hours and stores debug metadata, not assumptions', async () => {
    expect(await refreshTokenNow()).toMatchObject({ ok: true, expiresAt: expiry })
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_expires_at: expiry, token_obtained_at: issued })
  })

  it('refuses exactly expired tokens without API calls', async () => {
    setSettings({ token_expires_at: new Date().toISOString() })
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    expect(fake.refresh).not.toHaveBeenCalled()
  })

  it('rejects a refreshed token belonging to another account', async () => {
    fake.profile.mockResolvedValue({ id: 'other', username: 'other' })
    fake.debug.mockResolvedValue({ ...metadata, userId: 'other' })
    const before = getSettings()
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    pendingCandidate(before)
  })

  it.each([{ expiresAt: null }, { issuedAt: 'invalid' }, { scopes: [] }, { isValid: false }])('rejects invalid refresh metadata %j', async (patch) => {
    fake.debug.mockResolvedValue({ ...metadata, ...patch })
    const before = getSettings()
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    pendingCandidate(before)
  })

  it('does not use OAuth callback dates when actual metadata is missing', async () => {
    fake.debug.mockResolvedValue({ ...metadata, expiresAt: null })
    const before = getSettings()
    expect(await saveExchangedToken(refreshed)).toMatchObject({ ok: false })
    unchangedExceptRevision(before)
  })

  it('does not mutate real settings in mock mode', async () => {
    fake.mockMode.mockReturnValue(true)
    const before = getSettings()
    for (const operation of [() => saveToken(NEW), () => saveExchangedToken(refreshed), refreshProfileInfo, refreshTokenNow]) {
      expect(await operation()).toMatchObject({ ok: false })
    }
    clearToken()
    expect(getSettings()).toEqual(before)
    expect(fake.profile).not.toHaveBeenCalled()
    expect(fake.refresh).not.toHaveBeenCalled()
  })

  it('sanitizes pasted and refreshed tokens in user-visible errors', async () => {
    fake.profile.mockRejectedValue(new Error(`Rejected ${NEW}`))
    const result = await saveToken(NEW)
    expect(result).toMatchObject({ ok: false, error: 'Rejected [REDACTED]' })
    expect(await refreshTokenNow()).toMatchObject({ ok: false, error: 'Rejected [REDACTED]' })
    expect(fake.sanitize).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining([NEW]))
  })
})

describe('durable refresh candidates', () => {
  it('preserves a successful refresh when an invalid intent arrives before its response', async () => {
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const running = refreshTokenNow()
    expect(await saveToken('')).toMatchObject({ ok: false })
    response.resolve(refreshed)
    expect(await running).toMatchObject({ ok: false })
    expect(getSettings()).toMatchObject({ threads_access_token: OLD, token_credential_revision: 0 })
    expect(JSON.parse(getSettings().token_refresh_candidate).token).toBe(NEW)
    expect(fake.profile).not.toHaveBeenCalled()
    expect(await refreshTokenNow()).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_refresh_candidate: '' })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })

  it('lets the latest explicit save supersede a candidate preserved during its validation', async () => {
    const refreshedResponse = deferred<typeof refreshed>()
    const profileResponse = deferred<{ id: string; username: string }>()
    fake.refresh.mockReturnValueOnce(refreshedResponse.promise)
    const running = refreshTokenNow()
    fake.profile.mockReturnValueOnce(profileResponse.promise)
    const saving = saveToken(OTHER)
    refreshedResponse.resolve(refreshed)
    expect(await running).toMatchObject({ ok: false })
    expect(getSettings().token_refresh_candidate).not.toBe('')
    profileResponse.resolve({ id: 'user-1', username: 'synthetic-user' })
    expect(await saving).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ threads_access_token: OTHER, token_refresh_candidate: '' })
  })
  it.each(['profile', 'debug', 'cooldown'] as const)('resumes after %s failure without refreshing twice', async (failure) => {
    const before = getSettings()
    if (failure === 'debug') fake.debug.mockRejectedValueOnce(new Error('Synthetic debug failure'))
    else fake.profile.mockRejectedValueOnce(new Error(failure === 'cooldown' ? 'Synthetic usage-header cooldown' : 'Synthetic profile failure'))
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    pendingCandidate(before)
    expect(await refreshTokenNow()).toMatchObject({ ok: true, expiresAt: expiry })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(fake.profile).toHaveBeenLastCalledWith(NEW)
    expect(fake.debug).toHaveBeenLastCalledWith(NEW)
    expect(getSettings()).toMatchObject({ threads_access_token: NEW,
      token_refresh_candidate: '', token_credential_revision: 1, token_revision: 1 })
  })

  it('resumes a persisted candidate even after the active token expires', async () => {
    setSettings({ token_expires_at: new Date().toISOString(), token_refresh_candidate: JSON.stringify({
      token: NEW, account: 'user-1', credentialRevision: 0,
    }) })
    expect(await refreshTokenNow(false)).toMatchObject({ ok: true })
    expect(fake.refresh).not.toHaveBeenCalled()
    expect(fake.profile).toHaveBeenCalledWith(NEW)
  })

  it('coalesces candidate validation with explicit profile recovery', async () => {
    fake.profile.mockRejectedValueOnce(new Error('Synthetic cooldown'))
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    const pending = deferred<typeof metadata>()
    fake.debug.mockReturnValueOnce(pending.promise)
    const first = refreshTokenNow()
    const second = refreshProfileInfo()
    await Promise.resolve()
    expect(fake.profile).toHaveBeenCalledTimes(2)
    expect(fake.debug).toHaveBeenCalledTimes(1)
    pending.resolve(metadata)
    expect(await first).toMatchObject({ ok: true })
    expect(await second).toMatchObject({ ok: true, userId: 'user-1', username: 'synthetic-user' })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })

  it.each(['clear', 'save', 'ABA'] as const)('cannot activate a candidate after %s', async (intent) => {
    const pending = deferred<typeof metadata>()
    fake.debug.mockReturnValueOnce(pending.promise)
    const first = refreshTokenNow()
    await Promise.resolve()
    await Promise.resolve()
    expect(getSettings().token_refresh_candidate).not.toBe('')
    if (intent === 'clear' || intent === 'ABA') clearToken()
    if (intent === 'save' || intent === 'ABA') {
      expect(await saveToken(intent === 'ABA' ? OLD : OTHER)).toMatchObject({ ok: true })
    }
    const current = getSettings()
    expect(current.token_refresh_candidate).toBe('')
    pending.resolve(metadata)
    expect(await first).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
  })

  it('keeps credential version and candidate on rejected save, then resumes under the fresh intent', async () => {
    fake.profile.mockRejectedValueOnce(new Error('Synthetic cooldown'))
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    const before = getSettings()
    expect(await saveToken('')).toMatchObject({ ok: false })
    unchangedExceptRevision(before)
    expect(getSettings().token_revision).toBe(before.token_revision + 1)
    expect(getSettings().token_credential_revision).toBe(before.token_credential_revision)
    expect(await refreshTokenNow()).toMatchObject({ ok: true })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(getSettings().token_credential_revision).toBe(1)
  })

  it('waits for older in-flight candidate validation before resuming a newer intent', async () => {
    const pending = deferred<typeof metadata>()
    fake.debug.mockReturnValueOnce(pending.promise)
    const first = refreshTokenNow()
    await Promise.resolve()
    await Promise.resolve()
    expect(await saveToken('')).toMatchObject({ ok: false })
    const second = refreshTokenNow()
    const third = refreshTokenNow()
    expect(fake.profile).toHaveBeenCalledTimes(1)
    pending.resolve(metadata)
    expect(await first).toMatchObject({ ok: false })
    expect(await second).toMatchObject({ ok: true })
    expect(await third).toMatchObject({ ok: true })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(fake.profile).toHaveBeenCalledTimes(2)
    expect(fake.debug).toHaveBeenCalledTimes(2)
  })

  it('advances the credential version only for activation and clear', async () => {
    expect(await saveToken('')).toMatchObject({ ok: false })
    expect(getSettings()).toMatchObject({ token_revision: 1, token_credential_revision: 0 })
    expect(await saveToken(NEW)).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ token_revision: 3, token_credential_revision: 1 })
    expect(await refreshProfileInfo()).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ token_revision: 5, token_credential_revision: 2 })
    clearToken()
    expect(getSettings()).toMatchObject({ token_revision: 6, token_credential_revision: 3, token_refresh_candidate: '' })
  })

  it('preserves usage-header cooldown while persisting and activating a candidate', async () => {
    const pause = JSON.stringify({ tokenHash: 'synthetic-hash', pauses: { cooldown: {
      reason: 'rate_limit', until: '2026-01-15T12:05:00.000Z', message: 'Synthetic cooldown',
    } } })
    fake.refresh.mockImplementationOnce(async () => {
      setSettings({ api_pause_state: pause })
      return refreshed
    })
    fake.profile.mockRejectedValueOnce(new Error('Synthetic active usage-header cooldown'))
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    expect(getSettings()).toMatchObject({ api_pause_state: pause, token_credential_revision: 0, threads_access_token: OLD })
    expect(await refreshTokenNow()).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ api_pause_state: pause, token_credential_revision: 1, threads_access_token: NEW })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })

  it.each([
    'invalid-json',
    JSON.stringify({ token: NEW, account: 'other', credentialRevision: 0 }),
    JSON.stringify({ token: NEW, account: 'user-1', credentialRevision: 99 }),
    JSON.stringify({ token: 'x'.repeat(8193), account: 'user-1', credentialRevision: 0 }),
  ])('fails closed on a malformed or mismatched candidate', async (candidate) => {
    setSettings({ token_refresh_candidate: candidate })
    const before = getSettings()
    expect(await refreshTokenNow()).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(before)
    expect(fake.refresh).not.toHaveBeenCalled()
    expect(fake.profile).not.toHaveBeenCalled()
  })
})

describe('token revision races', () => {
  it('coalesces duplicate refresh calls into a single API refresh', async () => {
    const pending = deferred<typeof refreshed>()
    fake.refresh.mockReturnValue(pending.promise)
    const first = refreshTokenNow()
    const second = refreshTokenNow()
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    pending.resolve(refreshed)
    expect(await first).toMatchObject({ ok: true })
    expect(await second).toEqual(await first)
    expect(fake.debug).toHaveBeenCalledTimes(1)
  })

  it.each(['clear', 'save', 'profile', 'ABA'] as const)('discards a deferred refresh after %s', async (intent) => {
    const pending = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(pending.promise)
    const oldRefresh = refreshTokenNow()
    if (intent === 'clear' || intent === 'ABA') clearToken()
    if (intent === 'save') expect(await saveToken(OTHER)).toMatchObject({ ok: true })
    if (intent === 'ABA') expect(await saveToken(OLD)).toMatchObject({ ok: true })
    if (intent === 'profile') expect(await refreshProfileInfo()).toMatchObject({ ok: true })
    const current = getSettings()
    pending.resolve(refreshed)
    expect(await oldRefresh).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
  })

  it.each([{ threads_user_id: 'other-account' }, { threads_access_token: OTHER }])('checks token/account selection as well as revision %j', async (patch) => {
    const pending = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(pending.promise)
    const oldRefresh = refreshTokenNow()
    setSettings(patch)
    const current = getSettings()
    pending.resolve(refreshed)
    expect(await oldRefresh).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
  })

  it.each(['clear', 'save', 'invalid-save'] as const)('discards deferred validation after %s', async (intent) => {
    const pending = deferred<typeof metadata>()
    fake.debug.mockReturnValueOnce(pending.promise)
    const oldSave = saveToken(NEW)
    await Promise.resolve()
    if (intent === 'clear') clearToken()
    if (intent === 'save') expect(await saveToken(OTHER)).toMatchObject({ ok: true })
    if (intent === 'invalid-save') expect(await saveToken('')).toMatchObject({ ok: false })
    const current = getSettings()
    pending.resolve(metadata)
    expect(await oldSave).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
  })

  it.each(['clear', 'save', 'ABA'] as const)('discards deferred profile recovery after %s', async (intent) => {
    const pending = deferred<typeof metadata>()
    fake.debug.mockReturnValueOnce(pending.promise)
    const oldProfile = refreshProfileInfo()
    await Promise.resolve()
    if (intent === 'clear' || intent === 'ABA') clearToken()
    if (intent === 'save') expect(await saveToken(OTHER)).toMatchObject({ ok: true })
    if (intent === 'ABA') expect(await saveToken(OLD)).toMatchObject({ ok: true })
    const current = getSettings()
    pending.resolve(metadata)
    expect(await oldProfile).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
  })
})
