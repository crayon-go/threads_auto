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
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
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

function failSettingsRead(at = 1) {
  const prepare = db.prepare.bind(db)
  let reads = 0
  return vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql)
    if (sql === 'SELECT key, value FROM settings' && ++reads === at) {
      vi.spyOn(statement, 'all').mockImplementation(() => {
        throw new Error(`Synthetic SELECT failure ${OLD} ${NEW}`)
      })
    }
    return statement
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

it('does not report an old-token validation failure as a failure of an already installed replacement', async () => {
  const oldProfile = deferred<{ id: string; username: string }>()
  fake.profile.mockReturnValueOnce(oldProfile.promise)
  const profile = refreshProfileInfo()
  expect(await refreshTokenNow()).toMatchObject({ ok: true })
  const installed = getSettings()
  expect(installed.threads_access_token).toBe(NEW)
  oldProfile.reject(new Error(`Old token rejected ${OLD}`))
  expect(await profile).toMatchObject({ ok: false, error: expect.stringContaining('새로운 토큰 작업') })
  expect(getSettings()).toEqual(installed)
  expect(fake.refresh).toHaveBeenCalledTimes(1)
})

describe('strict token state reads', () => {
  const readFailure = { ok: false, error: '토큰 설정을 읽지 못했습니다. 잠시 후 다시 시도하세요.' }

  it.each([
    ['save reservation', () => saveToken(NEW), 1],
    ['rejected save reservation', () => saveToken(''), 1],
    ['OAuth save reservation', () => saveExchangedToken(refreshed), 1],
    ['profile entry', refreshProfileInfo, 1],
    ['profile reservation', refreshProfileInfo, 2],
    ['refresh entry', refreshTokenNow, 1],
  ] as const)('fails closed before dispatch on %s read failure', async (_, operation, at) => {
    setSettings({ token_revision: 41, token_credential_revision: 17 })
    const rows = db.prepare('SELECT * FROM settings ORDER BY key').all()
    const spy = failSettingsRead(at)
    try {
      const result = await operation()
      expect(db.prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(rows)
      expect(fake.profile).not.toHaveBeenCalled()
      expect(fake.debug).not.toHaveBeenCalled()
      expect(fake.refresh).not.toHaveBeenCalled()
      expect(fake.exchange).not.toHaveBeenCalled()
      expect(result).toEqual(readFailure)
    } finally { spy.mockRestore() }
  })

  it('aborts clear without guessing revisions or changing rows', () => {
    setSettings({ token_revision: 41, token_credential_revision: 17 })
    const rows = db.prepare('SELECT * FROM settings ORDER BY key').all()
    const spy = failSettingsRead()
    try {
      expect(clearToken).toThrow(readFailure.error)
      expect(db.prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(rows)
      expect(db.inTransaction).toBe(false)
    } finally { spy.mockRestore() }
  })

  it.each([
    ['save CAS', () => saveToken(NEW), 2],
    ['profile post-validation', refreshProfileInfo, 3],
    ['profile CAS', refreshProfileInfo, 4],
    ['failed profile join check', refreshProfileInfo, 3],
  ] as const)('keeps stored credentials and pause on %s read failure', async (stage, operation, at) => {
    setSettings({ token_revision: 41, token_credential_revision: 17 })
    if (stage === 'failed profile join check') fake.debug.mockResolvedValueOnce({ ...metadata, isValid: false })
    const before = getSettings()
    const spy = failSettingsRead(at)
    try {
      expect(await operation()).toEqual(readFailure)
      expect(getSettings({ strict: true })).toEqual({ ...before, token_revision: 42 })
      expect(fake.refresh).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  it('does not persist a candidate using guessed scope after its refresh response', async () => {
    const before = getSettings()
    const spy = failSettingsRead(2)
    try {
      expect(await refreshTokenNow()).toEqual(readFailure)
      expect(getSettings({ strict: true })).toEqual(before)
      expect(fake.refresh).toHaveBeenCalledTimes(1)
      expect(fake.profile).not.toHaveBeenCalled()
      expect(fake.debug).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
    // The failed owner must not leave a settled promise in the refresh map.
    expect(await refreshTokenNow()).toMatchObject({ ok: true })
    expect(fake.refresh).toHaveBeenCalledTimes(2)
  })

  it.each([3, 4])('keeps the durable candidate and cleans up its owner after refresh read %s fails', async (at) => {
    const before = getSettings()
    const spy = failSettingsRead(at)
    try {
      expect(await refreshTokenNow()).toEqual(readFailure)
      pendingCandidate(before)
      expect(fake.profile).toHaveBeenCalledTimes(at === 3 ? 0 : 1)
    } finally { spy.mockRestore() }
    expect(await refreshProfileInfo()).toMatchObject({ ok: true })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_refresh_candidate: '', token_credential_revision: 1 })
  })

  it.each([['profile', refreshProfileInfo], ['refresh', refreshTokenNow]] as const)('does not dispatch candidate validation after an entry read fails (%s)', async (_, operation) => {
    setSettings({ token_revision: 41, token_credential_revision: 17, token_refresh_candidate: JSON.stringify({
      token: NEW, account: 'user-1', credentialRevision: 17,
    }) })
    const rows = db.prepare('SELECT * FROM settings ORDER BY key').all()
    const spy = failSettingsRead()
    try {
      expect(await operation()).toEqual(readFailure)
      expect(db.prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(rows)
      expect(fake.refresh).not.toHaveBeenCalled()
      expect(fake.profile).not.toHaveBeenCalled()
      expect(fake.debug).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
    expect(await operation()).toMatchObject({ ok: true })
    expect(fake.refresh).not.toHaveBeenCalled()
  })

  it.each([['profile', refreshProfileInfo], ['refresh', refreshTokenNow]] as const)('retains the candidate when a newer-intent join read fails (%s)', async (_, operation) => {
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const owner = refreshTokenNow()
    expect(await saveToken('')).toMatchObject({ ok: false })
    const before = getSettings()
    const joining = operation()
    // Candidate persistence and the owner's stale check succeed; the join's read fails.
    const spy = failSettingsRead(3)
    response.resolve(refreshed)
    try {
      const [ownerResult, joinedResult] = await Promise.all([owner, joining])
      expect(ownerResult).toMatchObject({ ok: false })
      expect(joinedResult).toEqual(readFailure)
      pendingCandidate(before)
      expect(fake.profile).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
    expect(await operation()).toMatchObject({ ok: true })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })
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

describe('profile and token refresh joins', () => {
  it.each([false, true])('joins before the candidate exists (newer rejected intent: %s)', async (newerIntent) => {
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const refreshing = refreshTokenNow()
    if (newerIntent) expect(await saveToken('')).toMatchObject({ ok: false })
    const before = getSettings()
    const profile = refreshProfileInfo()
    const afterStart = getSettings()
    response.resolve(refreshed)
    const [refreshResult, profileResult] = await Promise.all([refreshing, profile])
    expect(afterStart).toEqual(before)
    expect(refreshResult).toMatchObject({ ok: !newerIntent })
    expect(profileResult).toMatchObject({ ok: true, userId: 'user-1', username: 'synthetic-user', expiresAt: expiry })
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_refresh_candidate: '',
      token_revision: before.token_revision + 1, token_credential_revision: 1, api_pause_state: '', api_blocked_at: '' })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(fake.profile).toHaveBeenCalledExactlyOnceWith(NEW)
    expect(fake.debug).toHaveBeenCalledExactlyOnceWith(NEW)
  })

  it.each([
    ['before-candidate', 'valid'], ['candidate', 'valid'],
    ['before-candidate', 'invalid-debug'], ['candidate', 'invalid-debug'],
    ['before-candidate', 'failed-profile'], ['candidate', 'failed-profile'],
  ] as const)('joins a later refresh at %s after %s old-token validation', async (stage, validation) => {
    const oldMetadata = deferred<typeof metadata>()
    const oldProfile = deferred<{ id: string; username: string }>()
    const newMetadata = deferred<typeof metadata>()
    const response = deferred<typeof refreshed>()
    if (validation === 'failed-profile') fake.profile.mockReturnValueOnce(oldProfile.promise)
    else fake.debug.mockReturnValueOnce(oldMetadata.promise)
    const profile = refreshProfileInfo()
    await Promise.resolve()
    fake.debug.mockReturnValueOnce(newMetadata.promise)
    fake.refresh.mockReturnValueOnce(response.promise)
    const refreshing = refreshTokenNow()
    const before = getSettings()
    if (stage === 'candidate') {
      response.resolve(refreshed)
      await Promise.resolve()
      await Promise.resolve()
    }
    if (validation === 'failed-profile') oldProfile.reject(new Error(`Invalidated ${OLD}`))
    else oldMetadata.resolve({ ...metadata, isValid: validation === 'valid' })
    // Let profile validation finish while the refresh owner is still pending.
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const afterValidation = getSettings()
    response.resolve(refreshed)
    newMetadata.resolve({ ...metadata, expiresAt: refreshed.expiresAt })
    const results = await Promise.all([profile, refreshing])
    expect(afterValidation).toMatchObject({ threads_access_token: OLD,
      token_revision: before.token_revision, token_credential_revision: before.token_credential_revision,
      api_pause_state: before.api_pause_state, api_blocked_at: before.api_blocked_at })
    for (const result of results) expect(result).toMatchObject({ ok: true, expiresAt: refreshed.expiresAt })
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_refresh_candidate: '',
      token_revision: 2, token_credential_revision: 1, token_expires_at: refreshed.expiresAt })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(fake.profile.mock.calls).toEqual([[OLD], [NEW]])
  })

  it.each(['same-intent', 'newer-intent', 'profile-first', 'invalid-profile-first'] as const)('returns refresh failure without retrying (%s)', async (order) => {
    const response = deferred<typeof refreshed>()
    const oldMetadata = deferred<typeof metadata>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const profileFirst = order === 'profile-first' || order === 'invalid-profile-first'
    if (profileFirst) fake.debug.mockReturnValueOnce(oldMetadata.promise)
    const earlyProfile = profileFirst ? refreshProfileInfo() : null
    await Promise.resolve()
    const refreshing = refreshTokenNow()
    if (order === 'newer-intent') expect(await saveToken('')).toMatchObject({ ok: false })
    const before = getSettings()
    const profile = earlyProfile ?? refreshProfileInfo()
    oldMetadata.resolve({ ...metadata, isValid: order !== 'invalid-profile-first' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    response.reject(new Error(`Refresh rejected ${OLD}`))
    const results = await Promise.all([refreshing, profile])
    for (const result of results) expect(result).toEqual({ ok: false, error: 'Refresh rejected [REDACTED]' })
    expect(getSettings()).toEqual(before)
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })

  it('preserves a failed joined candidate for explicit recovery without another refresh', async () => {
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    fake.debug.mockRejectedValueOnce(new Error(`Invalid candidate ${NEW}`))
    const before = getSettings()
    const refreshing = refreshTokenNow()
    const profile = refreshProfileInfo()
    response.resolve(refreshed)
    const results = await Promise.all([refreshing, profile])
    for (const result of results) expect(result).toEqual({ ok: false, error: 'Invalid candidate [REDACTED]' })
    pendingCandidate(before)
    expect(fake.debug).toHaveBeenCalledTimes(1)
    expect(await refreshProfileInfo()).toMatchObject({ ok: true })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    expect(getSettings()).toMatchObject({ threads_access_token: NEW, token_refresh_candidate: '' })
  })

  it.each(['clear', 'save', 'ABA'] as const)('keeps %s newer than an already joined profile', async (intent) => {
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const refreshing = refreshTokenNow()
    const profile = refreshProfileInfo()
    if (intent !== 'save') clearToken()
    if (intent !== 'clear') expect(await saveToken(intent === 'ABA' ? OLD : OTHER)).toMatchObject({ ok: true })
    const current = getSettings()
    response.resolve(refreshed)
    for (const result of await Promise.all([refreshing, profile])) expect(result).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['clear and new save', true], ['clear and new save', false],
    ['rejected save', true], ['rejected save', false],
  ] as const)('does not let an old profile join after %s (old validation valid: %s)', async (intent, valid) => {
    const oldMetadata = deferred<typeof metadata>()
    fake.debug.mockReturnValueOnce(oldMetadata.promise)
    const profile = refreshProfileInfo()
    await Promise.resolve()
    if (intent === 'clear and new save') {
      clearToken()
      expect(await saveToken(OLD)).toMatchObject({ ok: true })
    } else expect(await saveToken('')).toMatchObject({ ok: false })
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const refreshing = refreshTokenNow()
    const current = getSettings()
    oldMetadata.resolve({ ...metadata, isValid: valid })
    expect(await profile).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(current)
    response.resolve(refreshed)
    expect(await refreshing).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ threads_access_token: NEW,
      token_credential_revision: current.token_credential_revision + 1 })
    expect(fake.refresh).toHaveBeenCalledTimes(1)
  })

  it.each([
    { token_credential_revision: 1 }, { threads_access_token: OTHER }, { threads_user_id: 'other-account' },
  ])('does not join a different credential scope %j', async (patch) => {
    const response = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(response.promise)
    const refreshing = refreshTokenNow()
    setSettings(patch)
    const current = getSettings()
    fake.profile.mockResolvedValue({ id: current.threads_user_id, username: 'synthetic-user' })
    fake.debug.mockResolvedValue({ ...metadata, userId: current.threads_user_id })
    expect(await refreshProfileInfo()).toMatchObject({ ok: true, userId: current.threads_user_id })
    const saved = getSettings()
    response.resolve(refreshed)
    expect(await refreshing).toMatchObject({ ok: false })
    expect(getSettings()).toEqual(saved)
    expect(fake.profile).toHaveBeenCalledExactlyOnceWith(current.threads_access_token)
    expect(fake.refresh).toHaveBeenCalledTimes(1)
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

  it.each(['clear', 'save', 'ABA'] as const)('discards a deferred refresh after %s', async (intent) => {
    const pending = deferred<typeof refreshed>()
    fake.refresh.mockReturnValueOnce(pending.promise)
    const oldRefresh = refreshTokenNow()
    if (intent === 'clear' || intent === 'ABA') clearToken()
    if (intent === 'save') expect(await saveToken(OTHER)).toMatchObject({ ok: true })
    if (intent === 'ABA') expect(await saveToken(OLD)).toMatchObject({ ok: true })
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
