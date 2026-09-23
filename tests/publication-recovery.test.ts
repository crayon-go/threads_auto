import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recoverPublication } from '../src/lib/services/publication-recovery'
import { getPublicationEvidence } from '../src/lib/clients/threads'
import { getPost, getPostMedia } from '../src/lib/services/queue'
import { getSettings, setSettings } from '../src/lib/settings'
import { recordApiPause } from '../src/lib/api-block'
import { publishDue } from '../src/lib/scheduler/jobs'
import { publishPost } from '../src/lib/services/publisher'
import { UNCERTAIN_PUBLICATION } from '../src/lib/services/post-safety'
import { db } from './setup'

vi.mock('@/lib/clients/threads', () => import('../src/lib/clients/threads'))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/redact', () => ({ sanitizeText: (text: string, secrets: string[] = []) =>
  secrets.reduce((out, secret) => secret ? out.split(secret).join('[REDACTED]') : out, text) }))

const mediaId = '12345678901234567890'
const permalink = 'https://www.threads.net/@synthetic/post/Proof_123'
const fetchLocal = vi.fn<typeof fetch>()
let detail: Record<string, unknown>
let rows: Record<string, unknown>[]
function response(body: unknown) { return new Response(JSON.stringify(body)) }
function credential() {
  const s = getSettings()
  return { token: s.threads_access_token, revision: s.token_credential_revision, userId: s.threads_user_id }
}
function post(type: 'post' | 'reply' | 'self_thread' = 'post') {
  return Number(db.prepare(`INSERT INTO posts (type,status,text,reply_to_threads_id,publication_uncertain,
    threads_container_id,container_fingerprint,attempt_count,error,created_at,publish_checked_at,publish_dispatched_at)
    VALUES (?,'failed','Synthetic proof',?,1,'container','fingerprint',2,'uncertain',
      '2026-01-15T10:00:00Z','2026-01-15T10:20:00Z','2026-01-15T10:30:00Z')`).run(type, type === 'post' ? null : '555').lastInsertRowid)
}
function asset(id: number, owner = id) {
  const assetId = Number(db.prepare(`INSERT INTO media_assets (filename,path,kind,status,used_by_post_id)
    VALUES ('video.mp4',?,'video','reserved',?)`).run(`/synthetic/${id}-${owner}.mp4`, owner).lastInsertRowid)
  db.prepare("INSERT INTO post_media (post_id,kind,local_path,asset_id) VALUES (?,'video',?,?)")
    .run(id, `/synthetic/${assetId}.mp4`, assetId)
  return assetId
}
function snapshot() {
  return ['posts', 'post_media', 'media_assets', 'incoming_replies'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
}

beforeEach(() => {
  setSettings({ threads_user_id: '777' })
  detail = { id: mediaId, owner: { id: '777' }, username: 'synthetic', text: 'Synthetic proof',
    media_type: 'TEXT_POST', timestamp: '2026-01-15T11:00:00+0000', permalink }
  rows = [{ id: mediaId, permalink }]
  fetchLocal.mockReset().mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1.0/me') return response({ id: '777', username: 'synthetic' })
    if (url.pathname === `/v1.0/${mediaId}`) return response(detail)
    if (['/v1.0/me/threads', '/v1.0/me/replies'].includes(url.pathname)) return response({ data: rows })
    throw new Error('Unexpected synthetic endpoint')
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchLocal)
})
afterEach(() => {
  for (const [input, init] of fetchLocal.mock.calls) {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://graph.threads.net')
    expect(url.pathname).toMatch(/^\/v1\.0\/(?:me(?:\/(?:threads|replies))?|\d+)$/)
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
    expect(init?.body).toBeUndefined()
  }
  vi.mocked(globalThis.fetch).mockRestore()
})

describe('publication proof recovery', () => {
  it.each([mediaId, permalink, 'https://threads.com/@synthetic/post/Proof_123/?xmt=share#fragment'])(
    'recovers %s with read-only proof and remote publication time', async (identifier) => {
      const id = post()
      expect(await recoverPublication(id, 0, identifier, true)).toEqual({ ok: true })
      expect(getPost(id)).toMatchObject({ status: 'published', threads_media_id: mediaId, publication_uncertain: 0,
        published_at: '2026-01-15T11:00:00Z', error: null, attempt_count: 2,
        threads_container_id: 'container', container_fingerprint: 'fingerprint', content_revision: 0,
        permalink: 'https://www.threads.com/@synthetic/post/Proof_123' })
      expect(fetchLocal).toHaveBeenCalledTimes(3)
    })

  it.each(['reply', 'self_thread'] as const)('proves exact %s target and performs linked reply bookkeeping', async (type) => {
    const id = post(type)
    rows[0] = { ...rows[0], is_reply: true, replied_to: { id: '555' } }
    db.prepare("INSERT INTO incoming_replies (threads_reply_id,replied_post_id,status) VALUES ('555',?,'drafted')").run(id)
    expect(await recoverPublication(id, 0, mediaId, true)).toEqual({ ok: true })
    expect(db.prepare('SELECT status FROM incoming_replies').get()).toEqual({ status: type === 'reply' ? 'responded' : 'drafted' })
    expect(fetchLocal.mock.calls.some(([url]) => new URL(String(url)).pathname.endsWith('/me/replies'))).toBe(true)
  })

  it('marks only owned, attached assets used without rewriting attachment history', async () => {
    const id = post()
    const other = post()
    const owned = asset(id)
    const foreign = asset(id, other)
    db.prepare("UPDATE posts SET media_type='CAROUSEL' WHERE id=?").run(id)
    detail.media_type = 'CAROUSEL'
    const attachments = getPostMedia(id)
    expect(await recoverPublication(id, 0, mediaId, true)).toEqual({ ok: true })
    expect(db.prepare('SELECT status,used_by_post_id,used_at FROM media_assets WHERE id=?').get(owned))
      .toMatchObject({ status: 'used', used_by_post_id: id, used_at: expect.any(String) })
    expect(db.prepare('SELECT status FROM media_assets WHERE id=?').get(foreign)).toEqual({ status: 'reserved' })
    expect(getPostMedia(id)).toEqual(attachments)
  })

  it('permits a legacy unsafe container but does not manufacture a fingerprint', async () => {
    const id = post()
    db.prepare("UPDATE posts SET status='approved',publication_uncertain=0,container_fingerprint=NULL,publish_dispatched_at=NULL WHERE id=?").run(id)
    expect(await recoverPublication(id, 0, mediaId, true)).toEqual({ ok: true })
    expect(getPost(id)?.container_fingerprint).toBeNull()
  })

  it('recovers earlier legacy evidence after scheduler inspection and quarantine using GETs only', async () => {
    const id = Number(db.prepare(`INSERT INTO posts
      (type,status,text,threads_container_id,created_at)
      VALUES ('post','approved','Synthetic proof','legacy-container','2026-01-15T10:00:00Z')`).run().lastInsertRowid)
    await publishDue()
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1,
      error: UNCERTAIN_PUBLICATION, attempt_count: 0, publish_checked_at: '2026-01-15T12:00:00Z',
      publish_dispatched_at: null, container_fingerprint: null })
    expect(fetchLocal).not.toHaveBeenCalled()
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(fetchLocal).not.toHaveBeenCalled()

    expect(await recoverPublication(id, 0, mediaId, true)).toEqual({ ok: true })
    expect(getPost(id)).toMatchObject({ status: 'published', published_at: '2026-01-15T11:00:00Z',
      publish_checked_at: '2026-01-15T12:00:00Z', publish_dispatched_at: null,
      threads_container_id: 'legacy-container', container_fingerprint: null, attempt_count: 0 })
    expect(fetchLocal).toHaveBeenCalledTimes(3)
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(fetchLocal).toHaveBeenCalledTimes(3)
  })

  it.each(['2026-01-15T12:00:00Z', 'invalid'])('ignores queue inspection %s when dispatch evidence exists', async (checked) => {
    const id = post()
    db.prepare('UPDATE posts SET publish_checked_at=? WHERE id=?').run(checked, id)
    expect(await recoverPublication(id, 0, mediaId, true)).toEqual({ ok: true })
    expect(getPost(id)).toMatchObject({ publish_checked_at: checked, publish_dispatched_at: '2026-01-15T10:30:00Z' })
  })

  it.each(['', 'invalid'])('fails closed on malformed non-NULL dispatch time %j', async (dispatched) => {
    const id = post()
    db.prepare('UPDATE posts SET publish_dispatched_at=? WHERE id=?').run(dispatched, id)
    const before = snapshot()
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
    expect(snapshot()).toEqual(before)
  })

  it.each(['2026-01-15T09:59:59Z', '2026-01-15T10:00:00Z'])('uses creation as the legacy NULL dispatch lower bound: %s', async (timestamp) => {
    const id = post()
    db.prepare("UPDATE posts SET publish_dispatched_at=NULL,publish_checked_at='2026-01-15T12:00:00Z' WHERE id=?").run(id)
    detail.timestamp = timestamp
    const before = snapshot()
    const valid = timestamp === '2026-01-15T10:00:00Z'
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: valid })
    if (!valid) expect(snapshot()).toEqual(before)
    expect(getPost(id)?.publish_dispatched_at).toBeNull()
  })

  it.each(['unconfirmed', 'stale', 'publishing', 'generation', 'ordinary', 'published'])(
    'rejects %s before requesting proof', async (state) => {
      const id = post()
      if (state === 'publishing' || state === 'published') db.prepare('UPDATE posts SET status=? WHERE id=?').run(state, id)
      if (state === 'generation') db.prepare("UPDATE posts SET generation_token='running' WHERE id=?").run(id)
      if (state === 'ordinary') db.prepare('UPDATE posts SET publication_uncertain=0 WHERE id=?').run(id)
      const before = snapshot()
      expect(await recoverPublication(id, state === 'stale' ? 1 : 0, mediaId, state !== 'unconfirmed')).toMatchObject({ ok: false })
      expect(snapshot()).toEqual(before)
      expect(fetchLocal).not.toHaveBeenCalled()
    })

  it.each([
    { owner: { id: '888' } }, { owner: undefined }, { id: '999' }, { text: 'Different' }, { text: undefined },
    { media_type: 'IMAGE' }, { media_type: undefined }, { username: 'someone_else' },
    { permalink: 'https://evil.invalid/post/Proof_123' }, { timestamp: 'invalid' },
    { timestamp: '2026-01-15T09:00:00Z' }, { timestamp: '2026-01-15T10:25:00Z' },
    { timestamp: '2026-01-15T13:00:00Z' }, { timestamp: '2026-01-15T11:00:00' },
  ])('preserves uncertainty on mismatched or missing evidence %j', async (patch) => {
    const id = post()
    Object.assign(detail, patch)
    const before = snapshot()
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
    expect(snapshot()).toEqual(before)
  })

  it.each([{ is_reply: true, replied_to: { id: '999' } }, { is_reply: true }, { replied_to: { id: '555' } }])(
    'rejects insufficient or wrong reply target %j', async (patch) => {
      const id = post('reply')
      Object.assign(rows[0], patch)
      const before = snapshot()
      expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
      expect(snapshot()).toEqual(before)
    })

  it.each(['revision', 'text', 'attachment', 'asset', 'credential', 'ABA', 'account', 'duplicate'])(
    'rejects a concurrent %s change after the last request starts', async (change) => {
      const id = post()
      const attached = asset(id)
      const other = post()
      const ordinaryFetch = fetchLocal.getMockImplementation()!
      let resolve!: (value: Response) => void
      fetchLocal.mockImplementation((input, init) => String(input).includes('/me/threads?')
        ? new Promise((done) => { resolve = done }) : ordinaryFetch(input, init))
      const operation = recoverPublication(id, 0, mediaId, true)
      await vi.advanceTimersByTimeAsync(0)
      if (change === 'revision') db.prepare('UPDATE posts SET content_revision=1 WHERE id=?').run(id)
      if (change === 'text') db.prepare("UPDATE posts SET text='changed' WHERE id=?").run(id)
      if (change === 'attachment') db.prepare("UPDATE post_media SET alt_text='changed' WHERE post_id=?").run(id)
      if (change === 'asset') db.prepare('UPDATE media_assets SET used_by_post_id=? WHERE id=?').run(other, attached)
      if (change === 'credential') setSettings({ threads_access_token: 'synthetic-new-token', token_credential_revision: 1 })
      if (change === 'ABA') setSettings({ token_credential_revision: 2 })
      if (change === 'account') setSettings({ threads_user_id: '888' })
      if (change === 'duplicate') db.prepare('UPDATE posts SET threads_media_id=? WHERE id=?').run(mediaId, other)
      const before = snapshot()
      resolve(response({ data: rows }))
      expect(await operation).toMatchObject({ ok: false })
      expect(snapshot()).toEqual(before)
    })

  it('rolls back publication and reply state if asset bookkeeping fails', async () => {
    const id = post('reply')
    asset(id)
    rows[0] = { ...rows[0], is_reply: true, replied_to: { id: '555' } }
    db.prepare("INSERT INTO incoming_replies (threads_reply_id,replied_post_id,status) VALUES ('555',?,'drafted')").run(id)
    db.exec("CREATE TEMP TRIGGER fail_usage BEFORE UPDATE OF status ON media_assets BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
    const before = snapshot()
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
    expect(snapshot()).toEqual(before)
  })

  it('allows only one of two competing recoveries to assign a remote ID', async () => {
    const first = post()
    const second = post()
    const results = await Promise.all([recoverPublication(first, 0, mediaId, true), recoverPublication(second, 0, mediaId, true)])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(db.prepare("SELECT COUNT(*) AS n FROM posts WHERE status='published'").get()).toEqual({ n: 1 })
  })

  it('rejects explicit reply evidence for a root post', async () => {
    const id = post()
    rows[0] = { ...rows[0], is_reply: true, replied_to: { id: '555' } }
    const before = snapshot()
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
    expect(snapshot()).toEqual(before)
  })

  it('rejects an impossible calendar date even when Date.parse normalizes it into the allowed interval', async () => {
    const id = post()
    db.prepare("UPDATE posts SET created_at='2025-02-01T00:00:00Z',publish_checked_at=NULL,publish_dispatched_at=NULL WHERE id=?").run(id)
    detail.timestamp = '2025-02-30T11:00:00Z'
    const before = snapshot()
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
    expect(snapshot()).toEqual(before)
  })

  it('does not change the original recovery timestamp on a repeated request', async () => {
    const id = post()
    expect(await recoverPublication(id, 0, mediaId, true)).toEqual({ ok: true })
    const before = snapshot()
    expect(await recoverPublication(id, 0, mediaId, true)).toMatchObject({ ok: false })
    expect(snapshot()).toEqual(before)
    expect(fetchLocal).toHaveBeenCalledTimes(3)
  })
})

describe('bounded read-only evidence client', () => {
  it.each(['https://evil.invalid/@synthetic/post/Proof_123', 'https://threads.com.evil.invalid/@synthetic/post/Proof_123',
    'http://threads.net/@synthetic/post/Proof_123', 'https://user@threads.net/@synthetic/post/Proof_123',
    'https://threads.net:444/@synthetic/post/Proof_123', 'https://threads.net/else/../@synthetic/post/Proof_123',
    'https://graph.threads.net/refresh_access_token', '123/threads_publish', '0', '1e10'])(
    'rejects invalid identifier without fetching: %s', async (identifier) => {
      await expect(getPublicationEvidence(identifier, credential(), false)).rejects.toThrow()
      expect(fetchLocal).not.toHaveBeenCalled()
    })

  it('reconstructs only fixed own-list GETs from cursors and stops after three pages', async () => {
    fetchLocal.mockResolvedValueOnce(response({ id: '777', username: 'synthetic' }))
    for (let i = 0; i < 3; i++) fetchLocal.mockResolvedValueOnce(response({ data: [], paging: {
      next: 'https://graph.threads.net/refresh_access_token', cursors: { after: `page-${i}` },
    } }))
    await expect(getPublicationEvidence(permalink, credential(), false)).rejects.toThrow('150')
    expect(fetchLocal).toHaveBeenCalledTimes(4)
    expect(new URL(String(fetchLocal.mock.calls[3][0])).searchParams.get('after')).toBe('page-1')
  })

  it('finds a URL on the second page, then fetches numeric owner proof', async () => {
    fetchLocal.mockResolvedValueOnce(response({ id: '777', username: 'synthetic' }))
      .mockResolvedValueOnce(response({ data: [], paging: { next: 'unused', cursors: { after: 'next' } } }))
    expect(await getPublicationEvidence(permalink, credential(), false)).toMatchObject({ id: mediaId, ownerId: '777', mediaType: 'TEXT' })
    expect(fetchLocal).toHaveBeenCalledTimes(4)
  })

  it.each(['auth', 'access', 'permission', 'rate_limit', 'transient'] as const)('honors %s pauses without probing', async (reason) => {
    recordApiPause(credential(), 'read', reason)
    await expect(getPublicationEvidence(mediaId, credential(), false)).rejects.toThrow()
    expect(fetchLocal).not.toHaveBeenCalled()
  })

  it('rejects credential rotation during URL detail proof, even on the final successful response', async () => {
    const ordinaryFetch = fetchLocal.getMockImplementation()!
    fetchLocal.mockImplementation(async (input, init) => {
      const result = await ordinaryFetch(input, init)
      if (new URL(String(input)).pathname === `/v1.0/${mediaId}`) setSettings({ token_credential_revision: 1 })
      return result
    })
    await expect(getPublicationEvidence(permalink, credential(), false)).rejects.toThrow('계정')
  })

  it('keeps proof valid across an intent-only credential revision change', async () => {
    const ordinaryFetch = fetchLocal.getMockImplementation()!
    fetchLocal.mockImplementation(async (input, init) => {
      const result = await ordinaryFetch(input, init)
      setSettings({ token_revision: 1 })
      return result
    })
    expect(await getPublicationEvidence(mediaId, credential(), false)).toMatchObject({ id: mediaId })
  })

  it.each([{}, { data: null }, { data: [null] }, { data: [{ id: mediaId, permalink }, { id: mediaId, permalink }] }])(
    'fails closed on malformed or ambiguous list proof %j', async (body) => {
      fetchLocal.mockResolvedValueOnce(response({ id: '777', username: 'synthetic' })).mockResolvedValueOnce(response(body))
      await expect(getPublicationEvidence(permalink, credential(), false)).rejects.toThrow()
    })
})
