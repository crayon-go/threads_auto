import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { collectMetrics, latestSnapshot, listSnapshots, snapshotBefore } from '../src/lib/services/metrics-collector'
import { collectNow } from '../src/app/analytics/actions'
import { getSettings, setSetting, setSettings } from '../src/lib/settings'
import { apiPause } from '../src/lib/api-block'
import { db } from './setup'

const hooks = vi.hoisted(() => ({ afterUser: vi.fn(), afterMedia: vi.fn() }))
vi.mock('@/lib/clients/threads', async () => {
  const real = await import('../src/lib/clients/threads')
  return { ...real,
    getUserInsights: async (...args: Parameters<typeof real.getUserInsights>) => {
      const result = await real.getUserInsights(...args)
      hooks.afterUser(args[0])
      return result
    },
    getMediaInsights: async (...args: Parameters<typeof real.getMediaInsights>) => {
      const result = await real.getMediaInsights(...args)
      hooks.afterMedia(args[0])
      return result
    },
  }
})
vi.mock('@/lib/services/metrics-collector', () => import('../src/lib/services/metrics-collector'))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/redact', () => ({ sanitizeText: (value: string, secrets: string[] = []) =>
  secrets.reduce((text, secret) => secret ? text.split(secret).join('[REDACTED]') : text, value) }))

const fetchLocal = vi.fn<typeof fetch>()
const switchAccount = () => setSettings({ threads_access_token: 'replacement-synthetic-token', threads_user_id: 'account-b', token_credential_revision: 1 })
const response = (name: string, value: number) => new Response(JSON.stringify({ data: [{ name, total_value: { value } }] }))
function published(mediaId = '1001', opts: { daysAgo?: number; type?: 'post' | 'reply' } = {}) {
  return Number(db.prepare(`INSERT INTO posts(type,status,text,threads_media_id,published_at)
    VALUES (?,'published','Synthetic post',?,strftime('%Y-%m-%dT%H:%M:%SZ','now',?))`)
    .run(opts.type ?? 'post', mediaId, `-${opts.daysAgo ?? 0} days`).lastInsertRowid)
}
const measured = (postId: number) => db.prepare('INSERT INTO post_metrics(post_id, views) VALUES (?, 1)').run(postId)

beforeEach(() => {
  setSettings({ threads_user_id: 'account-a' })
  hooks.afterUser.mockReset()
  hooks.afterMedia.mockReset()
  fetchLocal.mockReset().mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/threads_insights')) {
      return url.searchParams.get('metric') === 'followers_count'
        ? response('followers_count', url.pathname.includes('account-b') ? 999 : 5)
        : response('views', 11)
    }
    if (/\/\d+\/insights$/.test(url.pathname)) return response('views', 100)
    throw new Error('Unexpected synthetic endpoint')
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchLocal)
})
afterEach(() => { vi.mocked(globalThis.fetch).mockRestore() })

it('does not mix totals and followers when the account changes between their client calls', async () => {
  hooks.afterUser.mockImplementationOnce(switchAccount)
  expect(await collectMetrics()).toMatchObject({ snapshot: false, postsUpdated: 0, connectionChanged: true })
  expect(fetchLocal).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT * FROM metrics_snapshots').all()).toEqual([])
  expect(apiPause()).toBeNull()
})

it('discards a pending account snapshot when credentials change during followers', async () => {
  const ordinary = fetchLocal.getMockImplementation()!
  fetchLocal.mockImplementation(async (...args) => {
    if (new URL(String(args[0])).searchParams.get('metric') === 'followers_count') switchAccount()
    return ordinary(...args)
  })
  expect(await collectMetrics()).toMatchObject({ snapshot: false, postsUpdated: 0, connectionChanged: true })
  expect(fetchLocal).toHaveBeenCalledTimes(2)
  expect(db.prepare('SELECT * FROM metrics_snapshots').all()).toEqual([])
})

it('rechecks credentials after both successful client results and before persistence', async () => {
  hooks.afterUser.mockImplementation((metrics: string[]) => { if (metrics.includes('followers_count')) switchAccount() })
  expect(await collectMetrics()).toMatchObject({ snapshot: false, connectionChanged: true })
  expect(db.prepare('SELECT * FROM metrics_snapshots').all()).toEqual([])
  expect(fetchLocal).toHaveBeenCalledTimes(2)
})

it('checks credentials inside the account snapshot write transaction', async () => {
  const transaction = db.transaction.bind(db)
  let injected = false
  const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((fn) => {
    injected = true
    switchAccount()
    return transaction(fn)
  })
  try {
    expect(await collectMetrics()).toMatchObject({ snapshot: false, connectionChanged: true })
    expect(injected).toBe(true)
    expect(db.prepare('SELECT * FROM metrics_snapshots').all()).toEqual([])
    expect(getSettings().threads_user_id).toBe('account-b')
  } finally { spy.mockRestore() }
})

it('retains an already committed account snapshot but discards stale media results', async () => {
  published()
  hooks.afterMedia.mockImplementationOnce(switchAccount)
  expect(await collectMetrics()).toMatchObject({ snapshot: true, postsUpdated: 0, connectionChanged: true })
  expect(db.prepare('SELECT views,followers_count FROM metrics_snapshots').all()).toEqual([{ views: 11, followers_count: 5 }])
  expect(db.prepare('SELECT * FROM post_metrics').all()).toEqual([])
  expect(fetchLocal).toHaveBeenCalledTimes(3)
  expect(fetchLocal.mock.calls.every(([input]) => !String(input).includes('account-b'))).toBe(true)
})

it('does not attach a result to a post whose remote media mapping changed', async () => {
  const unchanged = published()
  const id = published('1002')
  hooks.afterMedia.mockImplementationOnce(() => db.prepare("UPDATE posts SET threads_media_id='2002' WHERE id=?").run(id))
  const result = await collectMetrics()
  expect(result).toMatchObject({ snapshot: true, postsUpdated: 1 })
  expect(result.errors).toHaveLength(1)
  expect(db.prepare('SELECT post_id,views FROM post_metrics').all()).toEqual([{ post_id: unchanged, views: 100 }])
})

it('does not invalidate unchanged credentials for an intent-only revision', async () => {
  published()
  hooks.afterUser.mockImplementationOnce(() => setSetting('token_revision', 99))
  expect(await collectMetrics()).toMatchObject({ snapshot: true, postsUpdated: 1, errors: [] })
  expect(db.prepare('SELECT views,followers_count FROM metrics_snapshots').all()).toEqual([{ views: 11, followers_count: 5 }])
  expect(db.prepare('SELECT views FROM post_metrics').all()).toEqual([{ views: 100 }])
})

it('reports connection changes as interrupted collection rather than an overall success', async () => {
  published()
  hooks.afterMedia.mockImplementationOnce(switchAccount)
  expect(await collectNow()).toMatchObject({ ok: false, message: expect.stringContaining('계정') })
})

it('stops additional media requests after persistence fails', async () => {
  published()
  published('1002')
  db.exec("CREATE TEMP TRIGGER fail_metrics BEFORE INSERT ON post_metrics BEGIN SELECT RAISE(ABORT,'Synthetic storage failure'); END")
  expect(await collectMetrics()).toMatchObject({ snapshot: true, postsUpdated: 0 })
  expect(db.prepare('SELECT * FROM post_metrics').all()).toEqual([])
  expect(fetchLocal).toHaveBeenCalledTimes(3)
})

it('joins simultaneous manual and scheduled collections without duplicate requests or snapshots', async () => {
  published()
  let release!: (value: Response) => void
  fetchLocal.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  const first = collectMetrics()
  const joined = collectMetrics()
  expect(joined).toBe(first)
  expect(fetchLocal).toHaveBeenCalledTimes(1)
  release(response('views', 11))
  const [a, b] = await Promise.all([first, joined])
  expect(a).toBe(b)
  expect(a).toMatchObject({ snapshot: true, postsUpdated: 1, errors: [] })
  expect(fetchLocal).toHaveBeenCalledTimes(3)
  expect(db.prepare('SELECT COUNT(*) AS n FROM metrics_snapshots').get()).toEqual({ n: 1 })
  await collectMetrics()
  expect(fetchLocal).toHaveBeenCalledTimes(6)
})

it('releases the shared collection after an unexpected settings failure', async () => {
  const prepare = db.prepare.bind(db)
  const spy = vi.spyOn(db, 'prepare').mockImplementationOnce(() => { throw new Error('Synthetic settings failure') })
  try { await expect(collectMetrics()).rejects.toThrow('Synthetic settings failure') }
  finally { spy.mockRestore() }
  expect(globalThis.__threadsAutoMetricsCollection).toBeUndefined()
  expect(await collectMetrics()).toMatchObject({ snapshot: true, errors: [] })
  expect(prepare('SELECT COUNT(*) AS n FROM metrics_snapshots').get()).toEqual({ n: 1 })
})

it('orders snapshots chronologically across legacy, ISO and offset timestamps, breaking ties by ID', () => {
  const insert = db.prepare('INSERT INTO metrics_snapshots(taken_at,views) VALUES (?,?)')
  insert.run('2026-01-15T12:00:00Z', 1)
  insert.run('2026-01-15 13:00:00', 2)
  insert.run('2026-01-15T23:00:00+0900', 3)
  insert.run('2026-01-15T14:00:00Z', 4)
  insert.run('invalid', 5)
  expect(listSnapshots().map((s) => s.views)).toEqual([1, 2, 3, 4])
  expect(listSnapshots(2).map((s) => s.views)).toEqual([3, 4])
  expect(latestSnapshot()?.views).toBe(4)
  expect(snapshotBefore('2026-01-15T12:30:00Z')?.views).toBe(1)
  expect(snapshotBefore('2026-01-15T22:30:00+0900')?.views).toBe(2)
  expect(snapshotBefore('2026-01-15T14:00:00Z')?.views).toBe(4)
  expect(snapshotBefore('2026-01-15T11:59:59Z')).toBeUndefined()
  expect(snapshotBefore('invalid')).toBeUndefined()
})

it('rotates the bounded post collection across cycles even when the first 40 have no metrics', async () => {
  // 먼저 볼 기간(3일)이 지난 글만 — 순환만 본다
  for (let i = 0; i < 45; i++) published(String(1000 + i), { daysAgo: 10 })
  const ordinary = fetchLocal.getMockImplementation()!
  fetchLocal.mockImplementation(async (...args) => {
    const url = new URL(String(args[0]))
    if (url.pathname.endsWith('/insights')) return new Response(JSON.stringify({ data: [] }))
    return ordinary(...args)
  })
  expect(await collectMetrics()).toMatchObject({ postsUpdated: 0, postsSkipped: 40 })
  expect(hooks.afterMedia.mock.calls.map(([id]) => id)).toEqual(Array.from({ length: 40 }, (_, i) => String(1044 - i)))
  hooks.afterMedia.mockClear()
  expect(await collectMetrics()).toMatchObject({ postsUpdated: 0, postsSkipped: 40 })
  expect(hooks.afterMedia.mock.calls.slice(0, 5).map(([id]) => id)).toEqual(['1004', '1003', '1002', '1001', '1000'])
  expect(new Set(hooks.afterMedia.mock.calls.map(([id]) => id)).size).toBe(40)
  // Empty provider responses still do not become zero-valued snapshots.
  expect(db.prepare('SELECT * FROM post_metrics').all()).toEqual([])
})

it('collects recent posts and unmeasured recent replies before the rotation, without moving its cursor', async () => {
  for (let i = 0; i < 20; i++) published(String(2000 + i), { daysAgo: 10 }) // 순환 몫
  const oldReply = published('3000', { type: 'reply', daysAgo: 1 })
  measured(oldReply) // 지표가 있는 최근 답글은 순환에서만 본다
  published('3001', { type: 'reply', daysAgo: 1 })
  measured(published('4000', { daysAgo: 2 })) // 지표가 있어도 최근 본글은 매번 본다
  published('4001', { daysAgo: 1 })
  published('5000', { daysAgo: 5 }) // 먼저 볼 기간이 지난 본글
  await collectMetrics()
  const first = hooks.afterMedia.mock.calls.map(([id]) => id)
  // 지표 없는 본글 → 지표 있는 본글 → 지표 없는 답글, 그다음 순환(최신순)
  expect(first.slice(0, 3)).toEqual(['4001', '4000', '3001'])
  expect(first.slice(3)).toEqual(['3000', '5000', ...Array.from({ length: 20 }, (_, i) => String(2019 - i))])
  // 커서는 순환의 마지막 글에 있다 — 먼저 본 글로 옮겨지지 않는다
  const cursor = JSON.parse((db.prepare("SELECT value FROM work_state WHERE key='metrics_post_cursor'").get() as { value: string }).value)
  expect(cursor.id).toBe(Number(db.prepare("SELECT id FROM posts WHERE threads_media_id='2000'").pluck().get()))
})

it('keeps rotation slots when many recent posts need collection', async () => {
  for (let i = 0; i < 35; i++) published(String(6000 + i), { daysAgo: 1 })
  for (let i = 0; i < 15; i++) published(String(7000 + i), { daysAgo: 10 })
  await collectMetrics()
  const ids = hooks.afterMedia.mock.calls.map(([id]) => id)
  expect(ids).toHaveLength(40)
  expect(ids.slice(0, 30)).toEqual(Array.from({ length: 30 }, (_, i) => String(6034 - i)))
  // 남은 10자리는 순환 — 먼저 보지 못한 최근 글부터 최신순
  expect(ids.slice(30)).toEqual([...['6004', '6003', '6002', '6001', '6000'], ...Array.from({ length: 5 }, (_, i) => String(7014 - i))])
})

it('starts a fresh post rotation for changed credentials and malformed cursors', async () => {
  published('1001', { daysAgo: 10 })
  const latest = published('1002', { daysAgo: 10 })
  await collectMetrics()
  db.prepare("UPDATE work_state SET value=json_set(value,'$.id',?) WHERE key='metrics_post_cursor'").run(latest)
  switchAccount()
  hooks.afterMedia.mockClear()
  await collectMetrics()
  expect(hooks.afterMedia.mock.calls.map(([id]) => id)).toEqual(['1002', '1001'])
  db.prepare("UPDATE work_state SET value='invalid' WHERE key='metrics_post_cursor'").run()
  hooks.afterMedia.mockClear()
  await collectMetrics()
  expect(hooks.afterMedia.mock.calls.map(([id]) => id)).toEqual(['1002', '1001'])
})
