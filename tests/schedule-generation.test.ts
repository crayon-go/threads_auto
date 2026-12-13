import { beforeEach, expect, it, vi } from 'vitest'
import { generateDueSlots, planToday, recoverStuckPublishing } from '../src/lib/scheduler/jobs'
import { dueForPublish } from '../src/lib/services/publisher'
import { publicationGate } from '../src/lib/services/publication-policy'
import { generateNewPost } from '../src/lib/services/content-generator'
import { getPost, todaysSchedule } from '../src/lib/services/queue'
import { approvePost } from '../src/lib/services/composer'
import { setSetting } from '../src/lib/settings'
import { api, db } from './setup'

const fake = vi.hoisted(() => ({ ai: vi.fn(), reserve: vi.fn(), warn: vi.fn(), usable: vi.fn((): unknown[] => []) }))
vi.mock('@/lib/services/content-generator', () => import('../src/lib/services/content-generator'))
vi.mock('@/lib/clients/claude', () => ({ ClaudeNotConfiguredError: class extends Error {},
  isClaudeConfigured: () => true, generateStructured: fake.ai, withRetry: (fn: () => unknown) => fn() }))
vi.mock('@/lib/services/media-manager', () => ({ listUsableAssets: fake.usable, reserveAssets: fake.reserve }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: fake.warn, logError: vi.fn() }))

const generated = { text: 'Synthetic generated text', point: 'Synthetic point', topic_tag: null,
  alt_texts: [], needs_review: false, review_reason: '' }
function slot(scheduled: string | null) {
  return Number(db.prepare("INSERT INTO posts(type,status,text,scheduled_at) VALUES ('post','draft','',?)").run(scheduled).lastInsertRowid)
}
beforeEach(() => {
  fake.ai.mockReset().mockResolvedValue(generated)
  fake.reserve.mockReset()
  fake.usable.mockReset().mockReturnValue([])
  setSetting('last_planned_date', '2026-01-15')
  setSetting('media_every_days', 0)
  // 쿠팡글 하루 몫은 상한에 따로 더해진다 (2026-12-13) — 여기서는 일상글만
  setSetting('coupang_every_days', 0)
})

it.each([
  ['2026-01-15T10:00:00Z', true], ['2026-01-15T10:00:00.000Z', true],
  ['2026-01-15T19:00:00+09:00', true], ['2026-01-15 10:00:00', true],
  ['2026-01-15T190000+0900', false], ['2026-01-15T19:00:00+0900', true], [' 2026-01-15T10:00:00Z ', true],
  ['2026-01-15T09:59:59.999Z', false], ['2026-01-15T12:30:00.000Z', true],
  ['2026-01-15T12:30:00.001Z', false], ['invalid', false], ['', false], [null, false],
] as const)('checks the current clock atomically at claim: %s (ready=%s)', async (scheduledAt, ready) => {
  const id = slot(scheduledAt)
  const before = getPost(id)
  const result = await generateNewPost({ slotPostId: id, schedulerSlot: { revision: 0, scheduledAt } })
  expect(result.ok).toBe(ready)
  expect(fake.ai).toHaveBeenCalledTimes(ready ? 1 : 0)
  expect(fake.reserve).not.toHaveBeenCalled()
  if (!ready) expect(getPost(id)).toEqual(before)
})

it('rechecks a second selected slot after waiting for the first generation', async () => {
  const first = slot('2026-01-15T10:00:01Z')
  const second = slot('2026-01-15T10:00:02Z')
  let finish!: () => void
  fake.ai.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(generated) }))
  const tick = generateDueSlots()
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(5000)
  finish()
  await tick
  expect(getPost(first)?.text).toBe(generated.text)
  expect(getPost(second)).toMatchObject({ status: 'rejected', text: '', generation_token: null, attempt_count: 0 })
  expect(fake.ai).toHaveBeenCalledTimes(1)
})

it.each(['revision', 'schedule', 'attempt limit', 'uncertainty'])('does not overwrite a waiting selected slot after %s changes', async (change) => {
  slot('2026-01-15T12:00:00Z')
  const second = slot('2026-01-15T12:01:00Z')
  let finish!: () => void
  fake.ai.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(generated) }))
  const tick = generateDueSlots()
  await vi.advanceTimersByTimeAsync(0)
  const mutation = { revision: 'content_revision=content_revision+1', schedule: "scheduled_at='2026-01-15T12:20:00Z'",
    'attempt limit': 'attempt_count=3', uncertainty: 'publication_uncertain=1' }[change]!
  db.prepare(`UPDATE posts SET ${mutation} WHERE id=?`).run(second)
  const changed = getPost(second)
  finish()
  await tick
  expect(getPost(second)).toEqual(changed)
  expect(fake.ai).toHaveBeenCalledTimes(1)
})

it('checks the selected identity again inside the claim, not only in the scheduler', async () => {
  const id = slot('2026-01-15T12:00:00Z')
  db.prepare("UPDATE posts SET scheduled_at='2026-01-15T12:10:00Z'").run()
  const current = getPost(id)
  expect(await generateNewPost({ slotPostId: id, schedulerSlot: { revision: 0, scheduledAt: '2026-01-15T12:00:00Z' } }))
    .toMatchObject({ ok: false, skipped: true })
  expect(getPost(id)).toEqual(current)
  expect(fake.ai).not.toHaveBeenCalled()
})

it('keeps manual unscheduled generation available without scheduler-only guards', async () => {
  const id = slot(null)
  expect(await generateNewPost({ slotPostId: id })).toMatchObject({ ok: true })
  expect(fake.ai).toHaveBeenCalledTimes(1)
})

it('preserves milliseconds in generation selection and rejects invalid slots without AI', async () => {
  vi.setSystemTime(new Date('2026-01-15T12:00:00.500Z'))
  const ready = slot('2026-01-15T12:30:00.499Z')
  const future = slot('2026-01-15T12:30:00.501Z')
  await generateDueSlots()
  expect(getPost(ready)?.text).toBe(generated.text)
  expect(getPost(future)).toMatchObject({ status: 'draft', generation_token: null })
  const malformed = slot('invalid')
  const empty = slot('')
  const calls = fake.ai.mock.calls.length
  await generateDueSlots()
  expect(getPost(malformed)?.status).toBe('rejected')
  expect(getPost(empty)?.status).toBe('rejected')
  expect(fake.ai).toHaveBeenCalledTimes(calls)
})

it('does not close an edited slot using a stale selection', async () => {
  const id = slot('2026-01-15T09:00:00Z')
  const prepare = db.prepare.bind(db)
  let changed = false
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (!changed && sql.includes("UPDATE posts SET status='rejected'")) {
      changed = true
      prepare("UPDATE posts SET text='Human edit',content_revision=1,error='Keep this' WHERE id=?").run(id)
    }
    return prepare(sql)
  })
  try { await generateDueSlots() } finally { spy.mockRestore() }
  expect(changed).toBe(true)
  expect(getPost(id)).toMatchObject({ status: 'draft', text: 'Human edit', content_revision: 1, error: 'Keep this' })
  expect(fake.warn.mock.calls.some((call) => String(call[1]).includes('닫았습니다'))).toBe(false)
  expect(fake.ai).not.toHaveBeenCalled()
})

it('recovers stale publishing timestamps chronologically, including invalid timestamps', () => {
  vi.setSystemTime(new Date('2026-01-15T12:00:00.500Z'))
  const stamps = ['2026-01-15T11:30:00.500Z', '2026-01-15T20:30:00.500+09:00',
    '2026-01-15 11:30:00.500', '2026-01-15T11:30:00.499Z', 'invalid', '2026-01-15T11:30:00.501Z',
    '2026-01-15T20:30:00.501+0900', ' 2026-01-15T11:30:00.501Z ']
  const ids = stamps.map((stamp) => {
    const id = slot(null)
    db.prepare("UPDATE posts SET status='publishing',updated_at=? WHERE id=?").run(stamp, id)
    return id
  })
  expect(recoverStuckPublishing()).toBe(5)
  for (const id of ids.slice(0, 5)) expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1 })
  for (const id of ids.slice(5)) expect(getPost(id)).toMatchObject({ status: 'publishing', publication_uncertain: 0 })
  expect(api.publishContainer).not.toHaveBeenCalled()
})

it('does not let future compact-offset or padded reservations consume the bounded selection', async () => {
  const future = [slot('2026-01-15T21:31:00+0900'), slot(' 2026-01-15T12:31:00Z ')]
  const due = slot('2026-01-15T21:00:00+0900')
  await generateDueSlots()
  expect(fake.ai).toHaveBeenCalledTimes(1)
  expect(getPost(due)?.text).toBe(generated.text)
  for (const id of future) expect(getPost(id)).toMatchObject({ status: 'draft', content_revision: 0, text: '' })
  db.prepare("UPDATE posts SET status='approved' WHERE id IN (?,?,?)").run(...future, due)
  expect(dueForPublish('2026-01-15T21:00:00+0900', 1).map((post) => post.id)).toEqual([due])
})

it.each(['cap', 'gap'])('counts compact-offset publications correctly for the %s gate', (kind) => {
  const old = slot(null)
  const recent = slot(null)
  db.prepare("UPDATE posts SET status='published',text='Published',published_at='2026-01-15T09:00:00Z' WHERE id=?").run(old)
  db.prepare("UPDATE posts SET status='published',text='Published',published_at=' 2026-01-15T20:59:00+0900 ' WHERE id=?").run(recent)
  const id = slot(null)
  db.prepare("UPDATE posts SET status='approved',text='Ready',content_checked_at='2026-01-15T12:00:00Z' WHERE id=?").run(id)
  setSetting('posts_per_day_max', kind === 'cap' ? 2 : 3)
  setSetting('min_gap_minutes', kind === 'gap' ? 90 : 0)
  expect(publicationGate(getPost(id)!)).toMatchObject({ kind: 'wait', message: expect.stringContaining(kind === 'cap' ? '상한' : '간격') })
})

it('preserves a fixed compact-offset reservation when filling the daily plan', async () => {
  vi.setSystemTime(new Date('2026-01-14T22:00:00Z'))
  setSetting('last_planned_date', '')
  setSetting('posts_per_day_min', 2); setSetting('posts_per_day_max', 2)
  setSetting('active_hours_start', 8); setSetting('active_hours_end', 10); setSetting('min_gap_minutes', 60)
  const existing = slot('2026-01-15T08:00:00+0900')
  const before = getPost(existing)
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
  try { await planToday() } finally { random.mockRestore() }
  expect(getPost(existing)).toEqual(before)
  expect(db.prepare('SELECT scheduled_at FROM posts WHERE id<>?').all(existing)).toEqual([{ scheduled_at: '2026-01-15T00:00:00Z' }])
})

it('preserves a valid future compact-offset reservation through approval and timeline lookup', () => {
  const scheduledAt = ' 2026-01-16T08:00:00+0900 '
  const id = slot(scheduledAt)
  db.prepare("UPDATE posts SET text='Ready for review',status='pending' WHERE id=?").run(id)
  expect(approvePost(id, 0)).toEqual({ ok: true })
  expect(getPost(id)?.scheduled_at).toBe(scheduledAt)
  expect(dueForPublish('2026-01-15T12:00:00Z')).toEqual([])
  expect(todaysSchedule('2026-01-15T15:00:00Z', '2026-01-16T15:00:00Z').map((post) => post.id)).toEqual([id])
})

it('asks a shari slot for a uniform photo and leaves other slots on the normal photo ratio (2026-11-27)', async () => {
  fake.usable.mockReturnValue([{ id: 1, kind: 'image', subject: 'person', category: 'crew_cabin' }])
  fake.reserve.mockResolvedValue([])
  // 바로 앞 스하리 글이 글만이었으니 이번엔 사진 차례
  db.prepare("INSERT INTO posts(type,status,text,kind,media_type,published_at) VALUES ('post','published','지난 스하리','shari','TEXT','2026-01-13T03:00:00Z')").run()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0)
  try {
    const shari = slot('2026-01-15T12:10:00Z')
    db.prepare("UPDATE posts SET kind='shari' WHERE id=?").run(shari)
    await generateDueSlots()
    // 유니폼 사진만 고르라는 조건을 넘긴다 (일반글 사진 몫이 꺼져 있어도 스하리는 따로 센다)
    expect(fake.reserve).toHaveBeenCalledOnce()
    const only = fake.reserve.mock.calls[0][4] as (a: { subject: string; category: string }) => boolean
    expect(only({ subject: 'person', category: 'crew_cabin' })).toBe(true)
    expect(only({ subject: 'scene', category: 'food_korean' })).toBe(false)

    // 사진을 못 받은 스하리 자리는 다음 회차에 다시 시도된다 — 여기서는 치워 두고 일반 자리만 본다
    db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(shari)
    fake.reserve.mockClear()
    slot('2026-01-15T12:20:00Z')
    await generateDueSlots()
    expect(fake.reserve).not.toHaveBeenCalled()
  } finally {
    random.mockRestore()
  }
})
