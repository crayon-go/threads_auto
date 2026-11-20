import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as threads from '../src/lib/clients/threads'
import { apiPause, recordApiPause } from '../src/lib/api-block'
import { createDraft } from '../src/lib/services/composer'
import { publishPost, setMediaUrlResolver } from '../src/lib/services/publisher'
import { getPost } from '../src/lib/services/queue'
import { mediaBindingError } from '../src/lib/services/media-bindings'
import { publishDue, checkReplies, refreshTokenIfNeeded } from '../src/lib/scheduler/jobs'
import { collectMetrics } from '../src/lib/services/metrics-collector'
import { fetchNewReplies } from '../src/lib/services/reply-monitor'
import { refreshProfileInfo, saveToken } from '../src/lib/services/token-manager'
import { getSettings, setSettings } from '../src/lib/settings'
import { db, media } from './setup'

// Only this integration suite replaces the harness's alias mock with real error classes and requests.
vi.mock('@/lib/clients/threads', () => import('../src/lib/clients/threads'))
// Availability/uncertainty workflows use real DB bindings without touching media bytes.
vi.mock('@/lib/services/media-integrity', () => {
  class MediaIntegrityError extends Error {}
  return { MediaIntegrityError, verifyPostMedia: async (id: number) => {
    const error = mediaBindingError(id)
    if (error) throw new MediaIntegrityError(error)
  } }
})
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/redact', () => ({ sanitizeText: (text: string, secrets: string[] = []) =>
  secrets.reduce((out, secret) => secret ? out.split(secret).join('[REDACTED]') : out, text) }))

const fetchLocal = vi.fn<typeof fetch>()
const cleanup = vi.fn(async () => {})
const token = 'synthetic-test-token'
let credential: { token: string; revision: number }
const quota = { data: [{ quota_usage: 0, config: { quota_total: 250 }, reply_quota_usage: 0, reply_config: { quota_total: 1_000 } }] }
function response(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), { status, headers })
}
function rejection(status: number, code?: number) {
  return response({ error: { code, message: code === 200 ? 'API access blocked.' : 'Synthetic rejection' } }, status)
}
function draft(video = false) {
  const result = createDraft({ text: 'Synthetic publication', media_type: video ? 'VIDEO' : 'TEXT' }, { forceStatus: 'approved' })
  if (!result.ok) throw new Error(result.error)
  if (video) {
    const hash = 'a'.repeat(64)
    const asset = db.prepare(`INSERT INTO media_assets (filename, path, kind, status, screen_state, used_by_post_id, source_sha256)
      VALUES (?, ?, 'video', 'reserved', 'passed', ?, ?)`)
      .run(`video-${result.id}.mp4`, `/synthetic/video-${result.id}.mp4`, result.id, hash)
    db.prepare(`INSERT INTO post_media (post_id, kind, local_path, asset_id, source_sha256, media_sha256)
      VALUES (?, 'video', ?, ?, ?, ?)`)
      .run(result.id, `/synthetic/video-${result.id}.mp4`, asset.lastInsertRowid, hash, hash)
  }
  return result.id
}
async function finish<T>(operation: Promise<T>) {
  await vi.advanceTimersByTimeAsync(0)
  await vi.runAllTimersAsync()
  return operation
}
function publishedFixtures() {
  return [draft(), draft(), draft()].map((id) => {
    // SQLite's wall clock is independent of Vitest's clock; use its clock for lookback fixtures.
    db.prepare("UPDATE posts SET status='published', threads_media_id=?, published_at=datetime('now') WHERE id=?")
      .run(String(1000 + id), id)
    return id
  })
}
function debugBody() {
  return { data: { is_valid: true, user_id: 'synthetic-user',
    expires_at: Math.floor(Date.now() / 1_000) + 86_400,
    issued_at: Math.floor(Date.now() / 1_000) - 172_800, scopes: threads.REQUIRED_SCOPES } }
}

beforeEach(() => {
  setSettings({ threads_user_id: 'synthetic-user' })
  const settings = getSettings()
  credential = { token: settings.threads_access_token, revision: settings.token_credential_revision }
  fetchLocal.mockReset().mockImplementation(async () => { throw new Error('Unexpected synthetic fetch') })
  cleanup.mockClear()
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchLocal)
  setMediaUrlResolver(async () => ({ urls: [{ kind: 'video', url: 'https://example.invalid/video.mp4' }], cleanup }))
})
afterEach(() => { vi.mocked(globalThis.fetch).mockRestore() })

describe('publisher availability and uncertainty', () => {
  it.each([
    { name: 'auth', status: 401, code: 190, calls: 1 },
    { name: 'rate', status: 429, code: 4, calls: 1 },
    { name: 'access', status: 403, code: 200, calls: 1 },
    { name: 'server', status: 503, code: 1, calls: 2 },
    { name: 'missing quota', status: 200, code: undefined, calls: 1 },
  ])('blocks $name quota errors before consuming any attempt', async ({ status, code, calls }) => {
    const id = draft(true)
    fetchLocal.mockImplementation(async () => status === 200 ? response({ data: [] }) : rejection(status, code))
    expect(await finish(publishPost(id))).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0, publication_uncertain: 0, threads_container_id: null })
    expect(fetchLocal).toHaveBeenCalledTimes(calls)
    expect(fetchLocal.mock.calls.every(([url]) => new URL(String(url)).pathname.endsWith('/threads_publishing_limit'))).toBe(true)
    expect(cleanup).not.toHaveBeenCalled()
    expect(media.markUsed).not.toHaveBeenCalled()
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
  })

  it.each([
    { name: 'auth', status: 401, code: 190 },
    { name: 'rate', status: 429, code: 4 },
    { name: 'access', status: 403, code: 200 },
    { name: 'permission', status: 403, code: 10 },
    { name: 'local pause', status: 200, code: undefined },
  ])('restores approval and the prior attempt budget after $name during publish', async ({ status, code }) => {
    const id = draft(true)
    db.prepare('UPDATE posts SET attempt_count=2 WHERE id=?').run(id)
    fetchLocal.mockResolvedValueOnce(response(quota))
      .mockResolvedValueOnce(response({ id: 'synthetic-container' }))
      .mockResolvedValueOnce(response({ status: 'FINISHED' }, 200,
        status === 200 ? { 'x-app-usage': '{"call_count":95}' } : undefined))
      .mockResolvedValueOnce(rejection(status, code))
    expect(await finish(publishPost(id))).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 2, publication_uncertain: 0,
      threads_container_id: 'synthetic-container', threads_media_id: null, container_fingerprint: expect.any(String) })
    expect(fetchLocal).toHaveBeenCalledTimes(status === 200 ? 3 : 4)
    expect(fetchLocal.mock.calls.filter(([url]) => String(url).includes('/threads_publish?') || String(url).endsWith('/threads_publish')))
      .toHaveLength(status === 200 ? 0 : 1)
    expect(cleanup).not.toHaveBeenCalled()
    expect(media.markUsed).not.toHaveBeenCalled()
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets').get()).toEqual({ status: 'reserved', used_by_post_id: id })
  })

  it.each(['500', 'network', 'timeout', 'missing ID', 'invalid JSON'] as const)(
    'preserves uncertainty after publish %s rather than returning to approved', async (kind) => {
      const id = draft(true)
      fetchLocal.mockResolvedValueOnce(response(quota))
        .mockResolvedValueOnce(response({ id: 'synthetic-container' }))
        .mockResolvedValueOnce(response({ status: 'FINISHED' }))
      if (kind === '500') fetchLocal.mockResolvedValueOnce(rejection(500, 1))
      if (kind === 'network') fetchLocal.mockRejectedValueOnce(new TypeError('Synthetic lost response'))
      if (kind === 'timeout') fetchLocal.mockImplementationOnce(() => new Promise<never>(() => {}))
      if (kind === 'missing ID') fetchLocal.mockResolvedValueOnce(response({}))
      if (kind === 'invalid JSON') fetchLocal.mockResolvedValueOnce(new Response('not-json'))
      expect(await finish(publishPost(id))).toMatchObject({ ok: false, retryable: false })
      expect(getPost(id)).toMatchObject({ status: 'failed', attempt_count: 1, publication_uncertain: 1,
        threads_container_id: 'synthetic-container', threads_media_id: null })
      expect(fetchLocal).toHaveBeenCalledTimes(4)
      expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
      expect(fetchLocal).toHaveBeenCalledTimes(4)
      expect(cleanup).not.toHaveBeenCalled()
      expect(media.markUsed).not.toHaveBeenCalled()
      expect(db.prepare('SELECT status FROM media_assets').get()).toEqual({ status: 'reserved' })
    })
})

describe('batch circuit breaking', () => {
  it.each([
    { status: 401, code: 190 }, { status: 429, code: 4 }, { status: 403, code: 200 },
  ])('publishDue stops its batch and later cycles after $status', async ({ status, code }) => {
    const ids = [draft(), draft(), draft()]
    fetchLocal.mockResolvedValueOnce(response(quota))
      .mockResolvedValueOnce(response({ id: 'synthetic-container' }))
      .mockResolvedValueOnce(response({ status: 'FINISHED' }))
      .mockResolvedValueOnce(rejection(status, code))
    await finish(publishDue())
    await publishDue()
    expect(fetchLocal).toHaveBeenCalledTimes(4)
    // This proves the scheduler stops, not merely that later clients reject locally.
    expect(media.blockedAttachmentReason.mock.calls).toEqual([[ids[0]]])
    for (const id of ids) expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0, publication_uncertain: 0 })
    for (const id of ids.slice(1)) expect(getPost(id)?.threads_container_id).toBeNull()
  })

  it.each([
    { status: 401, code: 190 }, { status: 429, code: 4 }, { status: 403, code: 200 },
  ])('metrics stops before followers or posts after global $status', async ({ status, code }) => {
    publishedFixtures()
    fetchLocal.mockResolvedValue(rejection(status, code))
    expect(await collectMetrics()).toMatchObject({ snapshot: false, postsUpdated: 0, blocked: code === 200 })
    await collectMetrics()
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(db.prepare('SELECT * FROM metrics_snapshots').all()).toEqual([])
    expect(db.prepare('SELECT * FROM post_metrics').all()).toEqual([])
  })

  it('metrics stops at the first globally paused post in a populated batch', async () => {
    publishedFixtures()
    fetchLocal.mockResolvedValueOnce(response({ data: [{ name: 'views', total_value: { value: 10 } }] }))
      .mockResolvedValueOnce(response({ data: [{ name: 'followers_count', total_value: { value: 5 } }] }))
      .mockResolvedValueOnce(rejection(429, 4))
    expect(await collectMetrics()).toMatchObject({ snapshot: true, postsUpdated: 0 })
    expect(fetchLocal).toHaveBeenCalledTimes(3)
    expect(db.prepare('SELECT * FROM post_metrics').all()).toEqual([])
  })

  it.each(['high usage', 'follower auth'] as const)('persists successful totals when %s halts followers and media collection', async (kind) => {
    publishedFixtures()
    fetchLocal.mockResolvedValueOnce(response({ data: [
      { name: 'views', total_value: { value: 10 } }, { name: 'likes', total_value: { value: 0 } },
    ] }, 200, kind === 'high usage' ? { 'x-app-usage': '{"call_count":95}' } : undefined))
    if (kind === 'follower auth') fetchLocal.mockResolvedValueOnce(rejection(401, 190))
    const result = await collectMetrics()
    expect(result).toMatchObject({ snapshot: true, postsUpdated: 0, postsSkipped: 0, blocked: false })
    expect(result.errors).toHaveLength(1)
    expect(apiPause()).toMatchObject({ reason: kind === 'high usage' ? 'rate_limit' : 'auth' })
    expect(fetchLocal).toHaveBeenCalledTimes(kind === 'high usage' ? 1 : 2)
    expect(new URL(String(fetchLocal.mock.calls[0][0])).searchParams.get('metric')).toBe(threads.USER_TOTAL_METRICS.join(','))
    if (kind === 'follower auth') {
      expect(new URL(String(fetchLocal.mock.calls[1][0])).searchParams.get('metric')).toBe('followers_count')
    }
    expect(fetchLocal.mock.calls.every(([url]) => new URL(String(url)).pathname === '/v1.0/synthetic-user/threads_insights')).toBe(true)
    expect(db.prepare('SELECT followers_count, views, likes, replies, reposts, quotes, clicks FROM metrics_snapshots').all())
      .toEqual([{ followers_count: null, views: 10, likes: 0, replies: null, reposts: null, quotes: null, clicks: null }])
    expect(db.prepare('SELECT * FROM post_metrics').all()).toEqual([])
    expect(await collectMetrics()).toMatchObject({ snapshot: false, postsUpdated: 0 })
    expect(fetchLocal).toHaveBeenCalledTimes(kind === 'high usage' ? 1 : 2)
    expect(db.prepare('SELECT COUNT(*) AS count FROM metrics_snapshots').get()).toEqual({ count: 1 })
  })

  it.each([
    { status: 401, code: 190 }, { status: 429, code: 4 }, { status: 403, code: 200 },
  ])('reply collection stops at the first global $status', async ({ status, code }) => {
    publishedFixtures()
    fetchLocal.mockResolvedValue(rejection(status, code))
    expect(await fetchNewReplies()).toMatchObject({ postsChecked: 1, added: 0 })
    await fetchNewReplies()
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    expect(db.prepare('SELECT * FROM incoming_replies').all()).toEqual([])
  })

  it('scheduler skips reply and token jobs entirely during a global pause', async () => {
    recordApiPause(credential, 'read', 'rate_limit')
    await checkReplies()
    await refreshTokenIfNeeded()
    expect(getSettings().last_reply_check_at).toBe('')
    expect(fetchLocal).not.toHaveBeenCalled()
    // Shared denied service stubs also prove neither job delegated work.
  })
})

describe('token validation with real client pauses', () => {
  it('records a late 429 after a rejected empty save advances intent but not the credential generation', async () => {
    let resolve!: (res: Response) => void
    fetchLocal.mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    const rejected = expect(threads.getPost('post')).rejects.toMatchObject({ status: 429, code: 4 })
    const before = getSettings()
    expect(await saveToken('')).toMatchObject({ ok: false })
    expect(getSettings()).toEqual({ ...before, token_revision: before.token_revision + 1 })
    expect(getSettings().token_credential_revision).toBe(credential.revision)
    expect(fetchLocal).toHaveBeenCalledTimes(1)
    resolve(rejection(429, 4))
    await rejected
    expect(apiPause()).toMatchObject({ reason: 'rate_limit', until: new Date(Date.now() + 300_000).toISOString() })
    expect(JSON.parse(getSettings().api_pause_state).pauses).toEqual({ cooldown: apiPause() })
    await expect(threads.getProfile(token)).rejects.toMatchObject({ requestSent: false, pause: { reason: 'rate_limit' } })
    expect(fetchLocal).toHaveBeenCalledTimes(1)
  })

  it('explicit recovery cannot bypass or erase a rate cooldown', async () => {
    recordApiPause(credential, 'read', 'rate_limit')
    const before = getSettings().api_pause_state
    expect(await refreshProfileInfo()).toMatchObject({ ok: false })
    expect(getSettings().api_pause_state).toBe(before)
    expect(fetchLocal).not.toHaveBeenCalled()
  })

  it.each(['profile', 'replacement'] as const)('successful %s validation preserves a cooldown observed on debug success', async (kind) => {
    recordApiPause(credential, 'profile', 'auth')
    fetchLocal.mockResolvedValueOnce(response({ id: 'synthetic-user', username: 'synthetic' }))
      .mockResolvedValueOnce(response(debugBody(), 200, { 'x-app-usage': '{"call_count":95}' }))
    const replacement = 'synthetic-replacement-token-'.repeat(3)
    const outcome = kind === 'profile' ? await refreshProfileInfo() : await saveToken(replacement)
    expect(outcome).toMatchObject({ ok: true })
    expect(getSettings()).toMatchObject({ threads_access_token: kind === 'profile' ? token : replacement,
      token_revision: 2, token_credential_revision: 1, api_blocked_at: '' })
    expect(JSON.parse(getSettings().api_pause_state).pauses).toEqual({ cooldown: apiPause() })
    expect(apiPause()).toMatchObject({ reason: 'rate_limit', until: new Date(Date.now() + 60_000).toISOString() })
    await expect(threads.getProfile(getSettings().threads_access_token)).rejects.toMatchObject({ requestSent: false })
    expect(fetchLocal).toHaveBeenCalledTimes(2)
  })
})

describe('reply target permission', () => {
  function replyDraft() {
    const root = draft()
    db.prepare("UPDATE posts SET status='published', threads_media_id='9001', published_at=datetime('now') WHERE id=?").run(root)
    const id = Number(db.prepare(`INSERT INTO posts (type,status,text,reply_to_threads_id,parent_post_id,content_checked_at)
      VALUES ('reply','approved','Synthetic answer','555',?,strftime('%Y-%m-%dT%H:%M:%SZ','now'))`).run(root).lastInsertRowid)
    db.prepare(`INSERT INTO incoming_replies (threads_reply_id,root_post_id,parent_reply_id,replied_post_id,status,hide_status)
      VALUES ('555',?,'9001',?,'drafted','NOT_HUSHED')`).run(root, id)
    return id
  }
  const containerRejection = (status: number) => response({ error: { code: 10, message: 'Application does not have permission for this action' } }, status)

  it('cancels only that reply when Meta denies replying to one comment', async () => {
    const id = replyDraft()
    fetchLocal.mockResolvedValueOnce(response(quota)).mockResolvedValueOnce(containerRejection(400))
    expect(await finish(publishPost(id, undefined, { manual: true }))).toMatchObject({ ok: false, retryable: false })
    expect(getPost(id)).toMatchObject({ status: 'rejected', publication_uncertain: 0 })
    expect(db.prepare("SELECT status, declined_at IS NOT NULL AS declined FROM incoming_replies WHERE threads_reply_id='555'").get())
      .toEqual({ status: 'ignored', declined: 1 })
    expect(apiPause('publish')).toBeNull()
    expect(getSettings().api_pause_state).toBe('')
  })

  it('still pauses publishing when a top-level post gets the same error', async () => {
    const id = draft()
    fetchLocal.mockResolvedValueOnce(response(quota)).mockResolvedValueOnce(containerRejection(400))
    expect(await finish(publishPost(id, undefined, { manual: true }))).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved' })
    expect(apiPause('publish')).toMatchObject({ reason: 'permission' })
  })

  it('still pauses publishing on a 403 for a reply', async () => {
    const id = replyDraft()
    fetchLocal.mockResolvedValueOnce(response(quota)).mockResolvedValueOnce(containerRejection(403))
    expect(await finish(publishPost(id, undefined, { manual: true }))).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved' })
    expect(apiPause('publish')).toMatchObject({ reason: 'permission' })
  })
})
