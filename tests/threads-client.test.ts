import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as threads from '../src/lib/clients/threads'
import { apiPause, recordApiPause } from '../src/lib/api-block'
import { getSettings, setSettings } from '../src/lib/settings'
import * as settingsStore from '../src/lib/settings'

const mockMode = vi.hoisted(() => ({ enabled: false }))
vi.mock('@/lib/env', () => ({ isMockMode: () => mockMode.enabled }))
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
  mockMode.enabled = false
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
      () => threads.getConversation('123'), () => threads.getUserInsights(['views'])]) {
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
  const next = 'https://graph.threads.net/refresh_access_token?access_token=untrusted-token'
  const firstPage = { data: [{ id: '456' }], paging: { next, cursors: { after: 'page-1' } } }

  it('reads exactly one page per call using reconstructed parameters, never the next URL', async () => {
    fetchLocal.mockResolvedValueOnce(response(firstPage)).mockResolvedValueOnce(response({ data: [{ id: '789' }] }))
    const expectedCredential = { ...credential, userId: 'synthetic-user' }
    const first = await threads.getConversation('123', { expectedCredential })
    expect(first).toEqual({ replies: [{ id: '456' }], nextCursor: 'page-1' })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(await threads.getConversation('123', { after: first.nextCursor, expectedCredential }))
      .toEqual({ replies: [{ id: '789' }], nextCursor: null })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    for (const [index, [url, init]] of fetchLocal.mock.calls.entries()) {
      const parsed = new URL(String(url))
      expect(parsed.origin).toBe('https://graph.threads.net')
      expect(parsed.pathname).toBe('/v1.0/123/conversation')
      expect(Object.fromEntries(parsed.searchParams)).toEqual({
        access_token: token, limit: '50', reverse: 'false',
        fields: 'id,text,username,permalink,timestamp,media_type,media_url,thumbnail_url,shortcode,has_replies,root_post,replied_to,is_reply,is_reply_owned_by_me,hide_status',
        ...(index ? { after: 'page-1' } : {}),
      })
      expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
    }
    expect(apiPause()).toBeNull()
  })

  it('preserves API auth handling on an explicitly requested second page', async () => {
    fetchLocal.mockResolvedValueOnce(response(firstPage)).mockResolvedValueOnce(failure(401, 190, `Rejected ${token}`))
    const first = await threads.getConversation('123')
    await expect(threads.getConversation('123', { after: first.nextCursor }))
      .rejects.toMatchObject({ status: 401, code: 190, message: 'Rejected [REDACTED]' })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(new URL(String(fetchLocal.mock.calls[1][0])).pathname).toBe('/v1.0/123/conversation')
    expect(apiPause()).toMatchObject({ reason: 'auth', until: null })
    await expect(threads.getPost('post')).rejects.toMatchObject({ requestSent: false, pause: { reason: 'auth' } })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })

  it.each(['auth', 'access', 'permission', 'rate_limit', 'transient'] as const)(
    'checks a between-page %s pause before sending the next request', async (reason) => {
      fetchLocal.mockResolvedValueOnce(response(firstPage))
      const first = await threads.getConversation('123')
      recordApiPause(credential, 'replies', reason)
      await expect(threads.getConversation('123', { after: first.nextCursor }))
        .rejects.toMatchObject({ requestSent: false, pause: { reason } })
      expect(fetchLocal).toHaveBeenCalledTimes(1)
      expect(apiPause('replies')).toMatchObject({ reason })
      expect(vi.getTimerCount()).toBe(0)
    })

  it.each(['rotation', 'ABA', 'userId'] as const)('rejects a final page after credential %s without poisoning the new generation', async (kind) => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const rejected = expect(threads.getConversation('123')).rejects.toMatchObject({ requestSent: false, pause: { reason: 'auth' } })
    if (kind === 'userId') setSettings({ threads_user_id: 'different-user' })
    else setSettings({ threads_access_token: 'synthetic-new-token', token_revision: 1, token_credential_revision: 1 })
    if (kind === 'ABA') setSettings({ threads_access_token: token, token_revision: 3, token_credential_revision: 2 })
    resolve(response({ data: [] }))
    await rejected
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(apiPause()).toBeNull()
    expect(getSettings()).toMatchObject({ api_pause_state: '', api_blocked_at: '' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not invalidate the pagination snapshot for an intent-only revision change', async () => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const operation = threads.getConversation('123')
    setSettings({ token_revision: 1 })
    resolve(response(firstPage))
    expect(await operation).toEqual({ replies: [{ id: '456' }], nextCursor: 'page-1' })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(getSettings().token_credential_revision).toBe(credential.revision)
  })

  it.each([
    { token: 'stale-token' }, { revision: 1 }, { userId: 'stale-user' },
  ])('rejects stale expected credentials before sending: %j', async (patch) => {
    await expect(threads.getConversation('123', {
      expectedCredential: { ...credential, userId: 'synthetic-user', ...patch },
    })).rejects.toMatchObject({ requestSent: false, pause: { reason: 'auth' } })
    expect(fetchLocal).not.toHaveBeenCalled()
  })

  it('copies the caller credential rather than retaining a mutable reference', async () => {
    const expectedCredential = { ...credential, userId: 'synthetic-user' }
    fetchLocal.mockImplementationOnce(async () => {
      expectedCredential.userId = 'changed-user'
      setSettings({ threads_user_id: 'changed-user' })
      return response({ data: [] })
    })
    await expect(threads.getConversation('123', { expectedCredential }))
      .rejects.toMatchObject({ requestSent: false, pause: { reason: 'auth' } })
  })

  it('allows configured reads with an empty user ID', async () => {
    setSettings({ threads_user_id: '' })
    fetchLocal.mockResolvedValueOnce(response({ data: [] }))
    expect(await threads.getConversation('123')).toEqual({ replies: [], nextCursor: null })
  })
})

describe('conversation page contract', () => {
  const invalid = { name: 'ThreadsApiError', status: 400, requestSent: false }

  it.each([undefined, null, '123/../me', 'https://example.invalid', '', ' 123', '0', '-1', '1.2', '1'.repeat(41), 123])(
    'rejects invalid media ID %j without a request', async (mediaId) => {
      await expect(threads.getConversation(mediaId as string)).rejects.toMatchObject(invalid)
      expect(fetchLocal).not.toHaveBeenCalled()
    })

  it.each([
    { after: '' }, { after: ' ' }, { after: 'private\ncursor' }, { after: 'x'.repeat(2049) }, { after: 7 },
    { limit: 0 }, { limit: -1 }, { limit: 51 }, { limit: 1.5 }, { limit: NaN }, { limit: Infinity },
    { limit: '50' }, { limit: null }, null, [],
    { expectedCredential: null }, { expectedCredential: {} },
    { expectedCredential: { token: '', revision: 0, userId: '' } },
    { expectedCredential: { token, revision: -1, userId: '' } },
    { expectedCredential: { token, revision: 0, userId: null } },
  ])('rejects malformed local options %# without a request', async (opts) => {
    await expect(threads.getConversation('123', opts as Parameters<typeof threads.getConversation>[1]))
      .rejects.toMatchObject(invalid)
    expect(fetchLocal).not.toHaveBeenCalled()
  })

  it('rejects a missing configured token without a request', async () => {
    setSettings({ threads_access_token: '' })
    await expect(threads.getConversation('123')).rejects.toMatchObject(invalid)
    expect(fetchLocal).not.toHaveBeenCalled()
  })

  it.each([1, 50])('accepts limit %i and round-trips an opaque cursor without interpreting it', async (limit) => {
    const after = 'a+/=?&access_token=untrusted#fragment'
    fetchLocal.mockResolvedValueOnce(response({ data: [] }))
    expect(await threads.getConversation('123', { after, limit })).toEqual({ replies: [], nextCursor: null })
    const url = new URL(String(fetchLocal.mock.calls[0][0]))
    expect(url.searchParams.get('after')).toBe(after)
    expect(url.searchParams.get('access_token')).toBe(token)
    expect(url.searchParams.get('limit')).toBe(String(limit))
  })

  it.each([[], [{ id: '456' }]].map((data) => ({ data })))('does not infer completion from short/empty data: %j', async ({ data }) => {
    const after = 'a'.repeat(2048)
    fetchLocal.mockResolvedValueOnce(response({ data, paging: { next: 'not-a-url', cursors: { after } } }))
    expect(await threads.getConversation('123')).toEqual({ replies: data, nextCursor: after })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it('does not infer another page from a full page or a cursor without next', async () => {
    const data = Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1000) }))
    fetchLocal.mockResolvedValueOnce(response({ data, paging: { cursors: { after: 'unused' } } }))
    expect(await threads.getConversation('123', { after: null })).toEqual({ replies: data, nextCursor: null })
    expect(new URL(String(fetchLocal.mock.calls[0][0])).searchParams.has('after')).toBe(false)
  })

  it.each([
    {}, { data: null }, { data: {} }, { data: [null] }, { data: [[]] }, { data: [{}] },
    { data: [{ id: 456 }] }, { data: [{ id: '' }] }, { data: [{ id: '456', text: {} }] },
    { data: [{ id: '456', username: 7 }] }, { data: [{ id: '456', permalink: false }] },
    { data: [{ id: '456', timestamp: 7 }] }, { data: [{ id: '456', media_type: null }] },
    { data: [{ id: '456', shortcode: {} }] }, { data: [{ id: '456', has_replies: 'false' }] },
    { data: [{ id: '456', is_reply: 'true' }] }, { data: [{ id: '456', is_reply_owned_by_me: 0 }] },
    { data: [{ id: '456', hide_status: 'UNKNOWN' }] }, { data: [{ id: '456', hide_status: ['NOT_HUSHED'] }] },
    { data: [{ id: '456', root_post: { id: '999' } }] }, { data: [{ id: '456', root_post: null }] },
    { data: [{ id: '456', replied_to: {} }] },
    { data: Array.from({ length: 51 }, (_, i) => ({ id: String(i + 1000) })) },
    { data: [], paging: [] }, { data: [], paging: { next: 7 } }, { data: [], paging: { next: '' } },
    { data: [], paging: { next: 'untrusted-url' } },
    { data: [], paging: { next: 'untrusted-url', cursors: [] } },
    ...[null, '', ' ', 7, 'x'.repeat(2049)].map((after) => ({
      data: [], paging: { next: 'untrusted-url', cursors: { after } },
    })),
  ])('rejects malformed page %# without accepting partial replies', async (body) => {
    fetchLocal.mockResolvedValueOnce(response(body))
    await expect(threads.getConversation('123')).rejects.toMatchObject(invalid)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(apiPause()).toBeNull()
  })

  it('rejects data exceeding the requested page limit', async () => {
    fetchLocal.mockResolvedValueOnce(response({ data: [{ id: '456' }, { id: '789' }] }))
    await expect(threads.getConversation('123', { limit: 1 })).rejects.toMatchObject(invalid)
  })

  it.each(['null', '[]', '"unexpected"', 'not-json'])('rejects malformed response root %s', async (body) => {
    fetchLocal.mockImplementation(async () => new Response(body))
    const rejected = expect(threads.getConversation('123')).rejects.toMatchObject(invalid)
    await vi.runAllTimersAsync()
    await rejected
  })

  it.each(['same', 'local'] as const)('uses generic sanitized errors for a %s cursor failure', async (kind) => {
    const secretCursor = kind === 'same' ? 'private-cursor' : 'private-cursor\n'
    fetchLocal.mockResolvedValueOnce(response({ data: [], paging: {
      next: 'https://example.invalid/private', cursors: { after: secretCursor },
    } }))
    const error = await threads.getConversation('123', { after: secretCursor }).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(threads.ThreadsApiError)
    expect(error).toMatchObject(invalid)
    expect((error as Error).message).not.toContain('private')
    expect(fetchLocal).toHaveBeenCalledTimes(kind === 'same' ? 1 : 0)
  })

  it('accepts optional reply fields, matching roots, and private-account null fields without persistence', async () => {
    const replies: threads.ThreadsReply[] = [{
      id: '456', text: '', username: null, permalink: null, timestamp: '2026-01-15T12:00:00Z',
      media_type: 'TEXT_POST', shortcode: 'abc', has_replies: false, root_post: { id: '123' },
      replied_to: { id: '123' }, is_reply: true, is_reply_owned_by_me: false, hide_status: 'NOT_HUSHED',
    }]
    const before = getSettings()
    fetchLocal.mockResolvedValueOnce(response({ data: replies }))
    expect(await threads.getConversation('123')).toEqual({ replies, nextCursor: null })
    expect(getSettings()).toEqual(before)
  })

  it('returns a terminal mock page without credentials or network', async () => {
    mockMode.enabled = true
    setSettings({ threads_access_token: '', threads_user_id: '' })
    const page = await threads.getConversation('mock-media')
    expect(page.nextCursor).toBeNull()
    expect(page.replies).toHaveLength(4)
    expect(page.replies[0].id).toBe('mock-media_reply_1')
    expect(fetchLocal).not.toHaveBeenCalled()
  })
})

describe('insights credential snapshots', () => {
  const changed = {
    name: 'ThreadsRequestPausedError', requestSent: false,
    pause: { reason: 'auth', until: null, message: '조회 중 계정 연결이 변경돼 인사이트 조회를 중단했습니다.' },
  }
  const data = { data: [{ name: 'views', total_value: { value: 17 } }] }
  it('keeps account and media identifiers inside their read-only endpoint paths', async () => {
    const identifier = 'https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token'
    setSettings({ threads_user_id: identifier })
    fetchLocal.mockImplementation(async () => response(data))
    await threads.getUserInsights(['views'])
    await threads.getMediaInsights(identifier)
    const urls = fetchLocal.mock.calls.map(([input]) => new URL(String(input)))
    expect(urls[0].pathname).toBe(`/v1.0/${encodeURIComponent(identifier)}/threads_insights`)
    expect(urls[1].pathname).toBe(`/v1.0/${encodeURIComponent(identifier)}/insights`)
    expect(urls.every((url) => url.origin === 'https://graph.threads.net' && !url.searchParams.has('grant_type'))).toBe(true)
  })
  const changes = ['account', 'token', 'revision', 'ABA', 'userId'] as const
  const change = (kind: typeof changes[number]) => {
    if (kind === 'account') setSettings({ threads_access_token: 'new-token', threads_user_id: 'new-user', token_credential_revision: 1 })
    if (kind === 'token') setSettings({ threads_access_token: 'new-token' })
    if (kind === 'revision') setSettings({ token_credential_revision: 1 })
    if (kind === 'userId') setSettings({ threads_user_id: 'new-user' })
    if (kind === 'ABA') {
      setSettings({ threads_access_token: 'new-token', token_credential_revision: 1 })
      setSettings({ threads_access_token: token, token_credential_revision: 2 })
    }
  }

  describe.each(['user', 'media'] as const)('%s insights', (kind) => {
    const read = (expectedCredential?: threads.InsightsCredential) => kind === 'user'
      ? threads.getUserInsights(['views', 'likes'], { expectedCredential })
      : threads.getMediaInsights('synthetic-media', { expectedCredential })

    it('captures credentials from strict settings at entry and preserves the map contract', async () => {
      const settings = vi.spyOn(settingsStore, 'getSettings')
      fetchLocal.mockResolvedValueOnce(response(data))
      try {
        expect(await read()).toMatchObject({ views: 17, likes: null })
        expect(settings.mock.calls[0]).toEqual([{ strict: true }])
        const url = new URL(String(fetchLocal.mock.calls[0][0]))
        expect(url.pathname).toBe(kind === 'user' ? '/v1.0/synthetic-user/threads_insights' : '/v1.0/synthetic-media/insights')
        expect(url.searchParams.get('access_token')).toBe(token)
        expect(fetchLocal).toHaveBeenCalledTimes(1)
      } finally { settings.mockRestore() }
    })

    it.each(changes)('rejects stale %s context before sending a request', async (mutation) => {
      const expectedCredential = { ...credential, userId: 'synthetic-user' }
      change(mutation)
      await expect(read(expectedCredential)).rejects.toMatchObject(changed)
      expect(fetchLocal).not.toHaveBeenCalled()
      expect(apiPause()).toBeNull()
    })

    it.each(changes)('rejects a final successful response after %s changes', async (mutation) => {
      let resolve!: (res: Response) => void
      fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
      const rejected = expect(read()).rejects.toMatchObject(changed)
      change(mutation)
      const res = response(data)
      const text = vi.spyOn(res, 'text')
      resolve(res)
      await rejected
      expect(text).not.toHaveBeenCalled()
      expect(fetchLocal.mock.calls[0][1]?.signal?.aborted).toBe(true)
      expect(fetchLocal).toHaveBeenCalledTimes(1)
      expect(getSettings()).toMatchObject({ api_pause_state: '', api_blocked_at: '' })
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each(changes)('checks %s changes while consuming the final body', async (mutation) => {
      let resolve!: (body: string) => void
      const res = response(data)
      vi.spyOn(res, 'text').mockImplementation(() => new Promise((yes) => { resolve = yes }))
      fetchLocal.mockResolvedValueOnce(res)
      const rejected = expect(read()).rejects.toMatchObject(changed)
      await vi.advanceTimersByTimeAsync(0)
      change(mutation)
      resolve(JSON.stringify(data))
      await rejected
      expect(fetchLocal).toHaveBeenCalledTimes(1)
      expect(apiPause()).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each(changes)('does not retry after %s changes during backoff', async (mutation) => {
      fetchLocal.mockResolvedValueOnce(failure(503))
      const rejected = expect(read()).rejects.toMatchObject(changed)
      await vi.advanceTimersByTimeAsync(499)
      change(mutation)
      await vi.advanceTimersByTimeAsync(1)
      await rejected
      expect(fetchLocal).toHaveBeenCalledTimes(1)
      expect(apiPause()).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('allows intent-only token_revision changes during a retry', async () => {
      fetchLocal.mockResolvedValueOnce(failure(503)).mockResolvedValueOnce(response(data))
      const operation = read()
      await vi.advanceTimersByTimeAsync(499)
      setSettings({ token_revision: 1 })
      await vi.advanceTimersByTimeAsync(1)
      expect(await operation).toMatchObject({ views: 17 })
      expect(fetchLocal).toHaveBeenCalledTimes(2)
      expect(apiPause()).toBeNull()
    })

    it.each([false, true])('copies a caller-provided object (settings also mutated: %s)', async (alsoChangeSettings) => {
      const expectedCredential = { ...credential, userId: 'synthetic-user' }
      fetchLocal.mockImplementationOnce(async () => {
        Object.assign(expectedCredential, { token: 'new-token', revision: 1, userId: 'new-user' })
        if (alsoChangeSettings) change('account')
        return response(data)
      })
      const operation = read(expectedCredential)
      if (alsoChangeSettings) await expect(operation).rejects.toMatchObject(changed)
      else expect(await operation).toMatchObject({ views: 17 })
      expect(fetchLocal).toHaveBeenCalledTimes(1)
      expect(apiPause()).toBeNull()
    })

    it.each([
      { status: 401, code: 190, reason: 'auth' },
      { status: 429, code: 4, reason: 'rate_limit' },
      { status: 401, code: 100, reason: 'auth' },
      { status: 429, code: 100, reason: 'rate_limit' },
    ])('preserves same-credential explicit $status/$code failures', async ({ status, code, reason }) => {
      fetchLocal.mockResolvedValueOnce(failure(status, code, `Rejected ${token}`))
      await expect(read()).rejects.toMatchObject({ status, code, requestSent: true, message: 'Rejected [REDACTED]' })
      expect(apiPause('insights')).toMatchObject({ reason })
      expect(fetchLocal).toHaveBeenCalledTimes(1)
    })

    it.each(['auth', 'rate_limit', 'usage'] as const)('does not persist stale %s evidence onto a user-only account change', async (reason) => {
      const body = reason === 'usage' ? data : { error: { code: reason === 'auth' ? 190 : 4 } }
      const res = response(body, reason === 'usage' ? 200 : reason === 'auth' ? 401 : 429,
        { 'x-app-usage': JSON.stringify({ call_count: 100 }) })
      vi.spyOn(res, 'text').mockImplementation(async () => {
        change('userId')
        return JSON.stringify(body)
      })
      fetchLocal.mockResolvedValueOnce(res)
      await expect(read()).rejects.toMatchObject(changed)
      expect(getSettings()).toMatchObject({ api_pause_state: '', api_blocked_at: '' })
      expect(fetchLocal).toHaveBeenCalledTimes(1)
    })

    it.each([
      null, {}, [], { token: '' }, { token: ' ' }, { token: 12 },
      { revision: -1 }, { revision: 0.5 }, { revision: NaN }, { revision: Infinity },
      { revision: Number.MAX_SAFE_INTEGER + 1 }, { revision: '0' },
      { userId: '' }, { userId: ' ' }, { userId: null }, { userId: 12 },
    ])('fails closed for malformed supplied credentials %#', async (patch) => {
      const expected = patch === null || Array.isArray(patch) || Object.keys(patch).length === 0
        ? patch : { ...credential, userId: 'synthetic-user', ...patch }
      await expect(read(expected as threads.InsightsCredential)).rejects.toMatchObject(changed)
      expect(fetchLocal).not.toHaveBeenCalled()
      expect(apiPause()).toBeNull()
    })

    it.each([
      { threads_access_token: '' }, { threads_access_token: ' ' },
      { threads_user_id: '' }, { threads_user_id: ' ' },
      { token_credential_revision: -1 }, { token_credential_revision: 0.5 },
    ])('fails closed for missing or malformed settings %j', async (patch) => {
      setSettings(patch)
      await expect(read()).rejects.toMatchObject(changed)
      expect(fetchLocal).not.toHaveBeenCalled()
      expect(apiPause()).toBeNull()
    })

    it.each(['entry', 'response'] as const)('fails closed when strict settings cannot be read at %s', async (phase) => {
      const unavailable = new Error('Synthetic settings unavailable')
      const original = settingsStore.getSettings
      const settings = vi.spyOn(settingsStore, 'getSettings')
      const failStrict = () => settings.mockImplementation((opts) => {
        if (opts?.strict) throw unavailable
        return original(opts)
      })
      if (phase === 'entry') failStrict()
      fetchLocal.mockImplementationOnce(async () => { failStrict(); return response(data) })
      try {
        await expect(read()).rejects.toBe(unavailable)
        expect(fetchLocal).toHaveBeenCalledTimes(phase === 'entry' ? 0 : 1)
        expect(apiPause()).toBeNull()
      } finally { settings.mockRestore() }
    })

    it('retains mock behavior without credentials, strict settings reads, or requests', async () => {
      mockMode.enabled = true
      setSettings({ threads_access_token: '', threads_user_id: '' })
      const settings = vi.spyOn(settingsStore, 'getSettings').mockImplementation(() => { throw new Error('Unexpected settings read') })
      try {
        expect(await read()).toMatchObject({ views: expect.any(Number), likes: expect.any(Number) })
        expect(settings).not.toHaveBeenCalled()
        expect(fetchLocal).not.toHaveBeenCalled()
      } finally { settings.mockRestore() }
    })
  })

  it.each(changes)('never switches to %s credentials for shares fallback', async (mutation) => {
    fetchLocal.mockImplementationOnce(async () => {
      change(mutation)
      return failure(400, 100)
    })
    await expect(threads.getMediaInsights('synthetic-media')).rejects.toMatchObject(changed)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(apiPause()).toBeNull()
  })

  it.each(changes)('rejects the last shares fallback response after %s changes', async (mutation) => {
    fetchLocal.mockResolvedValueOnce(failure(400, 100)).mockImplementationOnce(async () => {
      change(mutation)
      return response(data)
    })
    await expect(threads.getMediaInsights('synthetic-media')).rejects.toMatchObject(changed)
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    expect(apiPause()).toBeNull()
    for (const [url] of fetchLocal.mock.calls) expect(new URL(String(url)).searchParams.get('access_token')).toBe(token)
  })

  it('shares fallback ignores caller mutation and permits intent-only revision changes', async () => {
    const expectedCredential = { ...credential, userId: 'synthetic-user' }
    fetchLocal.mockImplementationOnce(async () => {
      Object.assign(expectedCredential, { token: 'new-token', revision: 10, userId: 'new-user' })
      setSettings({ token_revision: 1 })
      return failure(400, 100)
    }).mockResolvedValueOnce(response(data))
    expect(await threads.getMediaInsights('synthetic-media', { expectedCredential })).toEqual({
      views: 17, likes: null, replies: null, reposts: null, quotes: null,
    })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
    for (const [index, [url]] of fetchLocal.mock.calls.entries()) {
      const parsed = new URL(String(url))
      expect(parsed.pathname).toBe('/v1.0/synthetic-media/insights')
      expect(parsed.searchParams.get('access_token')).toBe(token)
      expect(parsed.searchParams.get('metric')).toBe(index === 0 ? 'views,likes,replies,reposts,quotes,shares' : 'views,likes,replies,reposts,quotes')
    }
    expect(apiPause()).toBeNull()
  })

  it.each([{ status: 401, code: 190, reason: 'auth' }, { status: 429, code: 4, reason: 'rate_limit' }])(
    'preserves explicit $reason failure on shares fallback', async ({ status, code, reason }) => {
      fetchLocal.mockResolvedValueOnce(failure(400, 100)).mockResolvedValueOnce(failure(status, code))
      await expect(threads.getMediaInsights('synthetic-media')).rejects.toMatchObject({ status, code, requestSent: true })
      expect(apiPause()).toMatchObject({ reason })
      expect(fetchLocal).toHaveBeenCalledTimes(2)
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
