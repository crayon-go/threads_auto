import { expect, it, vi } from 'vitest'
import { db } from './setup'
import { dashboardRevision, dashboardStatus } from '../src/lib/services/dashboard-status'
import { GET } from '../src/app/api/dashboard/status/route'

const mocks = vi.hoisted(() => ({ verify: vi.fn((): string | null => null), variation: vi.fn(), scan: vi.fn(), categorize: vi.fn(), screen: vi.fn(), remaining: vi.fn() }))
const snapshots = vi.hoisted(() => vi.fn())
vi.mock('@/lib/services/studio-snapshot', () => ({ studioSnapshots: snapshots }))
vi.mock('@/lib/clients/media-host', () => ({ verifyMediaSignature: mocks.verify }))
vi.mock('@/lib/services/variation-queue', () => ({ variationProgress: mocks.variation }))
vi.mock('@/lib/services/inbox-scan', () => ({ scanProgress: mocks.scan }))
vi.mock('@/lib/services/media-screener', () => ({ categorizeProgress: mocks.categorize, bulkScreenProgress: mocks.screen, countPendingScreen: mocks.remaining }))

const request = (scope: string) => new Request(`https://example.invalid/api/dashboard/status?scope=${scope}&e=123&s=synthetic`)

it('keeps revision stable on reads, detects DB writes and reports active work without starting it', () => {
  const revision = dashboardRevision()
  expect(dashboardStatus()).toEqual({ active: false, revision })
  db.prepare("INSERT INTO activity_log(level,category,message) VALUES ('info','test','unrelated log')").run()
  expect(dashboardRevision()).toBe(revision)
  db.prepare("INSERT INTO posts(id,type,status,publish_requested_at) VALUES (1,'post','approved','2026-01-15T12:00:00Z')").run()
  const queued = dashboardStatus()
  expect(queued.active).toBe(true)
  expect(queued.revision).not.toBe(revision)
  expect(dashboardStatus()).toEqual(queued)
  db.prepare("UPDATE posts SET publish_started_at='2026-01-15T12:00:00Z' WHERE id=1").run()
  expect(dashboardStatus().revision).not.toBe(queued.revision)
  db.prepare('UPDATE posts SET publish_requested_at=NULL,publish_started_at=NULL WHERE id=1').run()
  expect(dashboardStatus().active).toBe(false)
})

it('rejects unauthorized status lookups before consulting the requested service', async () => {
  mocks.verify.mockReturnValueOnce('expired')
  const response = await GET(request('variation'))
  expect(response.status).toBe(403)
  expect(mocks.variation).not.toHaveBeenCalled()
  expect(response.headers.get('cache-control')).toBe('private, no-store')
})

it('returns only the selected status without writes or cacheable responses', async () => {
  const revision = dashboardRevision()
  mocks.variation.mockReturnValue({ jobs: [], recent: [], concurrency: 5 })
  mocks.scan.mockReturnValue({ running: false, step: null, startedAt: null, last: null })
  mocks.categorize.mockReturnValue({ running: false, total: 0, done: 0, failed: 0 })
  mocks.screen.mockReturnValue({ running: true, total: 10, done: 4, failed: 0, cancelling: false })
  mocks.remaining.mockReturnValue(6)
  expect(await (await GET(request('variation'))).json()).toEqual({ jobs: [], recent: [], concurrency: 5 })
  expect(await (await GET(request('scan'))).json()).toEqual({ running: false, step: null, startedAt: null, last: null })
  expect(await (await GET(request('bulk'))).json()).toMatchObject({ screen: { remaining: 6, done: 4 } })
  const response = await GET(request('background'))
  expect(await response.json()).toEqual({ active: false, revision })
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect((await GET(request('unknown'))).status).toBe(400)
  expect(dashboardRevision()).toBe(revision)
})

it('bounds Studio GET batches, preserves missing-job handling and hides operational errors', async () => {
  snapshots.mockReturnValue([{ id: 1, status: 'done' }])
  const response = await GET(new Request(`${request('studio').url}&ids=1,2`))
  expect(await response.json()).toEqual([{ id: 1, status: 'done' }])
  expect(snapshots).toHaveBeenCalledWith([1, 2])
  for (const ids of ['', '0', '-1', '1.5', '9007199254740992', Array.from({ length: 21 }, (_, i) => i + 1).join(',')]) {
    expect((await GET(new Request(`${request('studio').url}&ids=${ids}`))).status).toBe(400)
  }
  snapshots.mockImplementationOnce(() => { throw new Error('sensitive internal error') })
  const failed = await GET(new Request(`${request('studio').url}&ids=1`))
  expect(failed.status).toBe(500)
  expect(await failed.text()).not.toContain('sensitive')
})
