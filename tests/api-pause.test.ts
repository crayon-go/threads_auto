import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiPause, preserveRateLimitPause, recordApiPause, requestPause, type ApiScope } from '../src/lib/api-block'
import { getSettings, setSettings } from '../src/lib/settings'

vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

let credential: { token: string; revision: number }
const scopes: ApiScope[] = ['publish', 'replies', 'insights', 'profile', 'read']

beforeEach(() => {
  const settings = getSettings()
  credential = { token: settings.threads_access_token, revision: settings.token_credential_revision }
})

describe('persisted pause map', () => {
  it('uses the current synthetic token and revision-zero defaults', () => {
    expect(getSettings()).toMatchObject({ threads_access_token: 'synthetic-test-token', token_revision: 0,
      token_credential_revision: 0, api_pause_state: '' })
    recordApiPause(credential, 'publish', 'auth')
    const raw = getSettings().api_pause_state
    expect(raw).not.toContain(credential.token)
    expect(JSON.parse(raw)).toEqual({
      tokenHash: createHash('sha256').update(credential.token).digest('hex'),
      pauses: { account: { reason: 'auth', until: null, message: expect.any(String) } },
    })
    expect(apiPause()).toEqual(requestPause(credential, 'publish'))
  })

  it.each(scopes)('keeps permission failures local to %s and exposes them through apiPause()', (scope) => {
    recordApiPause(credential, scope, 'permission')
    for (const other of scopes) {
      if (other === scope) expect(apiPause(other)).toMatchObject({ reason: 'permission', until: null })
      else expect(apiPause(other)).toBeNull()
    }
    expect(apiPause()).toEqual(apiPause(scope))
  })

  it('retains independent scope entries instead of replacing the map', () => {
    recordApiPause(credential, 'replies', 'permission')
    recordApiPause(credential, 'insights', 'permission')
    expect(Object.keys(JSON.parse(getSettings().api_pause_state).pauses).sort()).toEqual(['insights', 'replies'])
    expect(apiPause('publish')).toBeNull()
  })

  it.each(['auth', 'access'] as const)('blocks every scope for %s but allows explicit probes', (reason) => {
    recordApiPause(credential, 'read', reason)
    for (const scope of scopes) {
      expect(requestPause(credential, scope)).toMatchObject({ reason })
      expect(requestPause(credential, scope, true)).toBeNull()
    }
    expect(Boolean(getSettings().api_blocked_at)).toBe(reason === 'access')
  })

  it('rate cooldown applies to all scopes, probes and candidate tokens until exact expiry', async () => {
    recordApiPause(credential, 'insights', 'rate_limit', 5_000)
    for (const scope of scopes) {
      expect(requestPause(credential, scope)).toMatchObject({ reason: 'rate_limit' })
      expect(requestPause({ token: 'synthetic-candidate', revision: 0 }, scope, true)).toMatchObject({ reason: 'rate_limit' })
    }
    setSettings({ threads_access_token: 'synthetic-replacement', token_revision: 1, token_credential_revision: 1 })
    expect(apiPause()).toMatchObject({ reason: 'rate_limit' })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(apiPause()).not.toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(apiPause()).toBeNull()
  })

  it.each(['auth', 'access', 'permission', 'transient', 'rate_limit'] as const)(
    'discards stale revision %s observations, including same-token ABA', (reason) => {
      setSettings({ token_revision: 2, token_credential_revision: 2 })
      recordApiPause(credential, 'publish', reason)
      expect(getSettings()).toMatchObject({ api_pause_state: '', api_blocked_at: '' })
    })

  it('ignores a different token auth response even when the revision matches', () => {
    recordApiPause({ token: 'synthetic-other', revision: 0 }, 'read', 'auth')
    expect(apiPause()).toBeNull()
    expect(getSettings().api_pause_state).toBe('')
  })

  it('does not apply a previous token hash to a replacement token', () => {
    recordApiPause(credential, 'publish', 'auth')
    setSettings({ threads_access_token: 'synthetic-replacement', token_revision: 1, token_credential_revision: 1 })
    expect(apiPause()).toBeNull()
  })

  it('never shortens or overwrites active rate cooldown with later errors', () => {
    recordApiPause(credential, 'publish', 'rate_limit', 120_000)
    const before = JSON.parse(getSettings().api_pause_state).pauses.cooldown
    for (const reason of ['auth', 'access', 'transient', 'rate_limit'] as const) {
      recordApiPause(credential, 'read', reason, 1_000)
      expect(JSON.parse(getSettings().api_pause_state).pauses.cooldown).toEqual(before)
      expect(apiPause()).toEqual(before)
      if (reason === 'auth' || reason === 'access') {
        expect(JSON.parse(getSettings().api_pause_state).pauses.account).toMatchObject({ reason, until: null })
      }
    }
    recordApiPause(credential, 'read', 'rate_limit', 180_000)
    expect(apiPause()).toMatchObject({ until: new Date(Date.now() + 180_000).toISOString() })
  })

  it.each([
    { terminal: 'auth', cooldown: 'rate_limit', terminalFirst: true },
    { terminal: 'auth', cooldown: 'rate_limit', terminalFirst: false },
    { terminal: 'auth', cooldown: 'transient', terminalFirst: true },
    { terminal: 'auth', cooldown: 'transient', terminalFirst: false },
    { terminal: 'access', cooldown: 'rate_limit', terminalFirst: true },
    { terminal: 'access', cooldown: 'rate_limit', terminalFirst: false },
    { terminal: 'access', cooldown: 'transient', terminalFirst: true },
    { terminal: 'access', cooldown: 'transient', terminalFirst: false },
  ] as const)('retains $terminal after $cooldown expires (terminal first: $terminalFirst)', async ({ terminal, cooldown, terminalFirst }) => {
    const reasons = terminalFirst ? [terminal, cooldown] : [cooldown, terminal]
    for (const reason of reasons) recordApiPause(credential, 'read', reason, 1_000)
    const raw = getSettings().api_pause_state
    const state = JSON.parse(raw)
    expect(state.pauses).toEqual({
      account: { reason: terminal, until: null, message: expect.any(String) },
      cooldown: { reason: cooldown, until: new Date(Date.now() + 1_000).toISOString(), message: expect.any(String) },
    })
    expect(apiPause()).toEqual(cooldown === 'rate_limit' ? state.pauses.cooldown : state.pauses.account)
    expect(requestPause(credential, 'profile', true)).toEqual(state.pauses.cooldown)
    await vi.advanceTimersByTimeAsync(999)
    expect(requestPause(credential, 'profile', true)).toEqual(state.pauses.cooldown)
    await vi.advanceTimersByTimeAsync(1)
    for (const scope of scopes) expect(requestPause(credential, scope)).toEqual(state.pauses.account)
    expect(apiPause()).toEqual(state.pauses.account)
    expect(requestPause(credential, 'profile', true)).toBeNull()
    expect(getSettings().api_pause_state).toBe(raw)
  })

  it('preserves only an active rate entry during credential validation', async () => {
    recordApiPause(credential, 'replies', 'permission')
    recordApiPause(credential, 'read', 'auth')
    recordApiPause(credential, 'read', 'rate_limit', 1_000)
    const state = JSON.parse(getSettings().api_pause_state)
    expect(JSON.parse(preserveRateLimitPause(getSettings().api_pause_state))).toEqual({
      tokenHash: state.tokenHash, pauses: { cooldown: state.pauses.cooldown },
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(preserveRateLimitPause(getSettings().api_pause_state)).toBe('')
    expect(apiPause()).toEqual(state.pauses.account)
  })

  it.each(['', 'not-json', 'null', '{}'])('tolerates absent or malformed persisted state %j', (raw) => {
    setSettings({ api_pause_state: raw })
    expect(apiPause()).toBeNull()
    expect(preserveRateLimitPause(raw)).toBe('')
  })
})
