import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as threads from '../src/lib/clients/threads'
import { apiPause, recordApiPause } from '../src/lib/api-block'
import { getSettings, setSettings } from '../src/lib/settings'

vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
// The real sanitizer inspects env; these tests exercise only synthetic credentials.
vi.mock('@/lib/redact', () => ({ sanitizeText: (text: string, secrets: string[] = []) =>
  secrets.reduce((out, secret) => secret ? out.split(secret).join('[REDACTED]') : out, text) }))

const fetchLocal = vi.fn<typeof fetch>()
const token = 'synthetic-test-token'
let credential: { token: string; revision: number }
const never = () => new Promise<never>(() => {})
function response(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), { status, headers })
}
function failure(status: number, code?: number, message = 'Synthetic rejection', headers?: HeadersInit) {
  return response({ error: { message, code } }, status, headers)
}

beforeEach(() => {
  setSettings({ threads_user_id: 'synthetic-user' })
  const settings = getSettings()
  credential = { token: settings.threads_access_token, revision: settings.token_credential_revision }
  fetchLocal.mockReset().mockImplementation(async () => { throw new Error('Unexpected synthetic fetch') })
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchLocal)
})
afterEach(() => { vi.mocked(globalThis.fetch).mockRestore() })

describe('request deadlines and retry bounds', () => {
  it.each(['fetch', 'body'] as const)('aborts a hanging %s at 30 seconds without retrying POST', async (phase) => {
    const res = response({ id: 'container' })
    const text = vi.spyOn(res, 'text').mockImplementation(never)
    fetchLocal.mockImplementation(phase === 'fetch' ? never : async () => res)
    const operation = threads.createContainer({ media_type: 'TEXT', text: 'Synthetic' })
    const rejected = expect(operation).rejects.toMatchObject({ status: 0, requestSent: true })
    const signal = fetchLocal.mock.calls[0][1]!.signal!
    expect(signal).toBeInstanceOf(AbortSignal)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(signal.aborted).toBe(true)
    expect(text).toHaveBeenCalledTimes(phase === 'body' ? 1 : 0)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('includes body consumption in the same deadline as fetch', async () => {
    const res = response({ id: 'container' })
    vi.spyOn(res, 'text').mockImplementation(never)
    fetchLocal.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(res), 20_000)))
    const rejected = expect(threads.publishContainer('container')).rejects.toMatchObject({ status: 0 })
    await vi.advanceTimersByTimeAsync(30_000)
    await rejected
    expect(fetchLocal.mock.calls[0][1]!.signal!.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['network', '500', 'timeout'] as const)('limits a transient GET %s to two attempts with 500ms backoff', async (kind) => {
    if (kind === 'network') fetchLocal.mockRejectedValue(new TypeError('Synthetic connection loss'))
    if (kind === '500') fetchLocal.mockImplementation(async () => failure(500, 1))
    if (kind === 'timeout') fetchLocal.mockImplementation(never)
    const rejected = expect(threads.getPost('post')).rejects.toBeInstanceOf(threads.ThreadsApiError)
    await vi.advanceTimersByTimeAsync(kind === 'timeout' ? 30_000 : 0)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(499)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    const [first, second] = fetchLocal.mock.calls.map(([, init]) => init!.signal!)
    expect(second).not.toBe(first)
    if (kind === 'timeout') {
      expect(first.aborted).toBe(true)
      expect(second.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(second.aborted).toBe(true)
    }
    await rejected
    expect(apiPause()).toMatchObject({ reason: 'transient' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers on the second GET and clears its deadline', async () => {
    fetchLocal.mockResolvedValueOnce(failure(503)).mockResolvedValueOnce(response({ id: 'post' }))
    const operation = threads.getPost('post')
    await vi.advanceTimersByTimeAsync(500)
    expect(await operation).toEqual({ id: 'post' })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(apiPause()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['create POST', () => threads.createContainer({ media_type: 'TEXT' })],
    ['publish POST', () => threads.publishContainer('container')],
    ['reply POST', () => threads.manageReply('reply', true)],
    ['OAuth POST', () => threads.exchangeCodeForToken('synthetic-code', {
      appId: 'synthetic-app', appSecret: 'synthetic-secret', redirectUri: 'https://example.invalid/callback',
    })],
    ['exchange GET', () => threads.exchangeForLongLivedToken(token, 'synthetic-secret')],
    ['refresh GET', () => threads.refreshToken()],
  ] as const)('never automatically retries %s', async (_, request) => {
    fetchLocal.mockImplementation(async () => failure(503))
    await expect(request()).rejects.toMatchObject({ status: 503 })
    await vi.runAllTimersAsync()
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it('does not retry code 100 even with HTTP 500', async () => {
    fetchLocal.mockResolvedValue(failure(500, 100))
    await expect(threads.getPost('post')).rejects.toMatchObject({ status: 500, code: 100 })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(apiPause()).toBeNull()
  })
})

describe('persisted API pauses', () => {
  it.each([
    { status: 401, code: 190, reason: 'auth', message: 'Invalid token' },
    { status: 429, code: 4, reason: 'rate_limit', message: 'Rate limited' },
    { status: 403, code: 200, reason: 'access', message: 'API access blocked.' },
  ])('stops all ordinary calls after $reason', async ({ status, code, reason, message }) => {
    fetchLocal.mockResolvedValue(failure(status, code, message))
    await expect(threads.getPost('post')).rejects.toMatchObject({ status, code })
    expect(apiPause()).toMatchObject({ reason })
    for (const request of [threads.getProfile, threads.getPublishingLimit,
      () => threads.getConversation('post'), () => threads.getUserInsights(['views'])]) {
      await expect(request()).rejects.toMatchObject({ requestSent: false, pause: { reason } })
    }
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it('limits permission failures to the endpoint scope', async () => {
    fetchLocal.mockResolvedValueOnce(failure(403, 10)).mockResolvedValueOnce(response({ id: 'profile' }))
    await expect(threads.getUserInsights(['views'])).rejects.toMatchObject({ code: 10 })
    await expect(threads.getMediaInsights('post')).rejects.toMatchObject({ requestSent: false })
    expect(await threads.getProfile()).toEqual({ id: 'profile' })
    expect(apiPause('insights')).toMatchObject({ reason: 'permission' })
    expect(apiPause('profile')).toBeNull()
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })

  it.each(['numeric', 'date'] as const)('honors %s Retry-After for rate cooldown, including probes', async (kind) => {
    const until = Date.now() + 90_000
    fetchLocal.mockResolvedValueOnce(failure(429, 4, 'Rate limited', {
      'Retry-After': kind === 'numeric' ? '90' : new Date(until).toUTCString(),
    })).mockResolvedValue(response({ id: 'profile' }))
    await expect(threads.getPost('post')).rejects.toMatchObject({ status: 429 })
    expect(apiPause()).toMatchObject({ reason: 'rate_limit', until: new Date(until).toISOString() })
    await vi.advanceTimersByTimeAsync(89_999)
    await expect(threads.getProfile(token)).rejects.toMatchObject({ requestSent: false })
    await expect(threads.debugToken('synthetic-candidate')).rejects.toMatchObject({ requestSent: false })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await threads.getProfile(token)).toEqual({ id: 'profile' })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })

  it.each(['numeric', 'date'] as const)('honors short %s Retry-After for transient GET backoff', async (kind) => {
    fetchLocal.mockResolvedValueOnce(failure(503, undefined, 'Busy', {
      'Retry-After': kind === 'numeric' ? '2' : new Date(Date.now() + 2_000).toUTCString(),
    })).mockResolvedValueOnce(response({ id: 'post' }))
    const operation = threads.getPost('post')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await operation).toEqual({ id: 'post' })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })

  it('defers rather than immediately retrying a long transient Retry-After', async () => {
    fetchLocal.mockResolvedValue(failure(503, undefined, 'Busy', { 'Retry-After': '120' }))
    await expect(threads.getPost('post')).rejects.toMatchObject({ status: 503 })
    expect(apiPause()).toMatchObject({ reason: 'transient', until: new Date(Date.now() + 120_000).toISOString() })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it.each([94, 95, 100])('applies the high-usage cooldown threshold at %i percent', async (usage) => {
    fetchLocal.mockResolvedValue(response({ id: 'post' }, 200, { 'x-app-usage': JSON.stringify({ call_count: usage }) }))
    expect(await threads.getPost('post')).toEqual({ id: 'post' })
    if (usage < 95) expect(apiPause()).toBeNull()
    else {
      expect(apiPause()).toMatchObject({ reason: 'rate_limit', until: new Date(Date.now() + 60_000).toISOString() })
      await expect(threads.getProfile(token)).rejects.toMatchObject({ requestSent: false })
      expect(fetchLocal).toHaveBeenCalledTimes(1)
    }
  })

  it.each(['auth', 'access'] as const)('explicit profile/debug probes bypass %s without clearing it', async (reason) => {
    recordApiPause(credential, 'read', reason)
    const before = getSettings().api_pause_state
    fetchLocal.mockImplementation(async () => response({ id: 'profile', data: { is_valid: true } }))
    await threads.getProfile(token)
    await threads.debugToken(token)
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(getSettings().api_pause_state).toBe(before)
    await expect(threads.getProfile()).rejects.toMatchObject({ requestSent: false })
    await expect(threads.debugToken()).rejects.toMatchObject({ requestSent: false })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })

  it.each([190, 4, 200])('a stale response code %i cannot poison newer credentials', async (code) => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const rejected = expect(threads.getPost('post')).rejects.toMatchObject({ code })
    setSettings({ threads_access_token: 'synthetic-new-token', token_revision: 1, token_credential_revision: 1 })
    resolve(failure(code === 4 ? 429 : 403, code, code === 200 ? 'API access blocked.' : 'Rejected'))
    await rejected
    expect(apiPause()).toBeNull()
    expect(getSettings()).toMatchObject({ api_pause_state: '', api_blocked_at: '' })
  })

  it.each([
    { kind: 'ordinary', reason: 'rate_limit' }, { kind: 'probe', reason: 'rate_limit' },
    { kind: 'ordinary', reason: 'auth' }, { kind: 'probe', reason: 'auth' },
  ] as const)('in-flight $kind success does not clear a newer $reason pause', async ({ kind, reason }) => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const operation = kind === 'probe' ? threads.getProfile(token) : threads.getPost('post')
    recordApiPause(credential, 'read', reason, 90_000)
    const before = getSettings().api_pause_state
    resolve(response({ id: 'post' }))
    await operation
    expect(getSettings().api_pause_state).toBe(before)
  })

  it('an old probe cannot overwrite a newer auth observation after an ABA token revision', async () => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const rejected = expect(threads.getProfile(token)).rejects.toMatchObject({ code: 200 })
    setSettings({ token_revision: 3, token_credential_revision: 2 })
    recordApiPause({ token, revision: getSettings().token_credential_revision }, 'profile', 'auth')
    const before = getSettings().api_pause_state
    resolve(failure(403, 200, 'API access blocked.'))
    await rejected
    expect(getSettings().api_pause_state).toBe(before)
    expect(getSettings().api_blocked_at).toBe('')
  })
})

describe('conversation credential snapshots', () => {
  const next = `https://graph.threads.net/v1.0/post/conversation?after=page-1&access_token=${token}`
  const firstPage = { data: [{ id: 'reply-1' }], paging: { next } }

  it('reads the next URL token and combines pages for the same credential generation', async () => {
    fetchLocal.mockResolvedValueOnce(response(firstPage)).mockResolvedValueOnce(response({ data: [{ id: 'reply-2' }] }))
    expect(await threads.getConversation('post')).toEqual([{ id: 'reply-1' }, { id: 'reply-2' }])
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(fetchLocal.mock.calls[1][0]).toBe(next)
    for (const [url] of fetchLocal.mock.calls) expect(new URL(String(url)).searchParams.get('access_token')).toBe(token)
    expect(apiPause()).toBeNull()
  })

  it('records second-page auth against the credential from the next URL', async () => {
    fetchLocal.mockResolvedValueOnce(response(firstPage)).mockResolvedValueOnce(failure(401, 190, `Rejected ${token}`))
    await expect(threads.getConversation('post')).rejects.toMatchObject({ status: 401, code: 190, message: 'Rejected [REDACTED]' })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(fetchLocal.mock.calls[1][0]).toBe(next)
    expect(apiPause()).toMatchObject({ reason: 'auth', until: null })
    await expect(threads.getPost('post')).rejects.toMatchObject({ requestSent: false, pause: { reason: 'auth' } })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })

  it.each(['auth', 'access', 'permission', 'rate_limit', 'transient'] as const)(
    'checks a between-page %s pause before sending the next request', async (reason) => {
      let resolve!: (res: Response) => void
      fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
      const rejected = expect(threads.getConversation('post')).rejects.toMatchObject({ requestSent: false, pause: { reason } })
      recordApiPause(credential, 'replies', reason)
      resolve(response(firstPage))
      await rejected
      expect(fetchLocal).toHaveBeenCalledTimes(1)
      expect(apiPause('replies')).toMatchObject({ reason })
      expect(vi.getTimerCount()).toBe(0)
    })

  it.each(['rotation', 'ABA'] as const)('stops pagination after credential %s without poisoning the new generation', async (kind) => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const rejected = expect(threads.getConversation('post')).rejects.toMatchObject({ requestSent: false, pause: { reason: 'auth' } })
    setSettings({ threads_access_token: 'synthetic-new-token', token_revision: 1, token_credential_revision: 1 })
    if (kind === 'ABA') setSettings({ threads_access_token: token, token_revision: 3, token_credential_revision: 2 })
    resolve(response(firstPage))
    await rejected
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(apiPause()).toBeNull()
    expect(getSettings()).toMatchObject({ api_pause_state: '', api_blocked_at: '' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not invalidate the pagination snapshot for an intent-only revision change', async () => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
      .mockResolvedValueOnce(response({ data: [{ id: 'reply-2' }] }))
    const operation = threads.getConversation('post')
    setSettings({ token_revision: 1 })
    resolve(response(firstPage))
    expect(await operation).toEqual([{ id: 'reply-1' }, { id: 'reply-2' }])
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(getSettings().token_credential_revision).toBe(credential.revision)
  })
})

describe('response contracts', () => {
  it('rejects invalid JSON on success and never retries a publish POST', async () => {
    fetchLocal.mockResolvedValue(new Response('not-json'))
    await expect(threads.publishContainer('container')).rejects.toMatchObject({ status: 0 })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it.each([null, [], 'unexpected'].map((body) => ({ body })))('rejects a non-object success body $body', async ({ body }) => {
    fetchLocal.mockResolvedValue(response(body))
    await expect(threads.publishContainer('container')).rejects.toMatchObject({ status: 0 })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it.each([{}, { data: [] }, { data: [{ quota_usage: 0, config: { quota_total: 250 } }] }])(
    'fails closed on missing publishing quota fields %j', async (body) => {
      fetchLocal.mockResolvedValue(response(body))
      await expect(threads.getPublishingLimit()).rejects.toMatchObject({ status: 0 })
      expect(fetchLocal).toHaveBeenCalledTimes(1)
    })

  it.each(['create', 'publish'] as const)('rejects a missing %s success ID', async (kind) => {
    fetchLocal.mockResolvedValue(response({}))
    const operation = kind === 'create' ? threads.createContainer({ media_type: 'TEXT' }) : threads.publishContainer('container')
    await expect(operation).rejects.toBeInstanceOf(threads.ThreadsApiError)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it('returns valid create/publish IDs and sends credentials only in POST bodies', async () => {
    fetchLocal.mockResolvedValueOnce(response({ id: 'container' })).mockResolvedValueOnce(response({ id: 'media' }))
    expect(await threads.createContainer({ media_type: 'TEXT', text: 'Synthetic text' })).toBe('container')
    expect(await threads.publishContainer('container')).toBe('media')
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchLocal.mock.calls) {
      expect(new URL(String(url)).search).toBe('')
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
      expect((init!.body as URLSearchParams).get('access_token')).toBe(token)
    }
    expect((fetchLocal.mock.calls[1][1]!.body as URLSearchParams).get('creation_id')).toBe('container')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('normalizes all required publishing quota fields without inventing defaults', async () => {
    fetchLocal.mockResolvedValue(response({ data: [{ quota_usage: 7, config: { quota_total: 250 },
      reply_quota_usage: 11, reply_config: { quota_total: 1_000 } }] }))
    expect(await threads.getPublishingLimit()).toEqual({ quotaUsage: 7, quotaTotal: 250, replyUsage: 11, replyTotal: 1_000 })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it('maps actual debug_token fields and requests the selected token', async () => {
    fetchLocal.mockResolvedValue(response({ data: {
      is_valid: true, user_id: 'synthetic-user', expires_at: 1_769_040_000, issued_at: 1_768_564_800,
      scopes: ['threads_basic', 42, 'threads_content_publish'],
    } }))
    expect(await threads.debugToken(token)).toEqual({
      isValid: true, userId: 'synthetic-user', expiresAt: '2026-01-22T00:00:00Z',
      issuedAt: '2026-01-16T12:00:00Z', scopes: ['threads_basic', 'threads_content_publish'],
    })
    const [url, init] = fetchLocal.mock.calls[0]
    const parsed = new URL(String(url))
    expect(parsed.pathname).toBe('/debug_token')
    expect(parsed.searchParams.get('input_token')).toBe(token)
    expect(parsed.searchParams.get('access_token')).toBe(token)
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
  })

  it('does not invent missing or malformed debug metadata', async () => {
    fetchLocal.mockResolvedValue(response({ data: {
      is_valid: 'true', user_id: 42, expires_at: 0, issued_at: -1, scopes: 'threads_basic',
    } }))
    expect(await threads.debugToken(token)).toEqual({ isValid: false, userId: '', expiresAt: null, issuedAt: null, scopes: [] })
  })
})
