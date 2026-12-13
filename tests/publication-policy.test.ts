import { beforeEach, describe, expect, it, vi } from 'vitest'
import { saveSchedule } from '@/app/settings/actions'
import { approvePost, createDraft, updateDraft, type DraftInput } from '@/lib/services/composer'
import { UNCERTAIN_PUBLICATION } from '@/lib/services/post-safety'
import { publicationGate } from '@/lib/services/publication-policy'
import { dueForPublish, publishPost } from '@/lib/services/publisher'
import { getPost } from '@/lib/services/queue'
import { publishDue, recoverStuckPublishing } from '@/lib/scheduler/jobs'
import { getSettings, setSetting } from '@/lib/settings'
import { scheduleEditVersion } from '@/lib/services/edit-versions'
import { nowIso } from '@/lib/time'
import { api, db, media } from './setup'

const types = ['post', 'reply', 'self_thread'] as const

function draft(input: Partial<DraftInput> = {}) {
  const result = createDraft({ text: 'Ready content', reply_to_threads_id: 'parent-media', ...input }, { forceStatus: 'approved' })
  if (!result.ok) throw new Error(result.error)
  if (input.type === 'reply' && input.reply_to_threads_id !== null && input.reply_to_threads_id !== '') {
    const root = createDraft({ text: 'Known root' }, { forceStatus: 'pending' })
    if (!root.ok) throw new Error(root.error)
    db.prepare("UPDATE posts SET status='published',threads_media_id=? WHERE id=?").run(`root-${root.id}`, root.id)
    const target = input.reply_to_threads_id ?? `target-${result.id}`
    db.prepare('UPDATE posts SET parent_post_id=?,reply_to_threads_id=? WHERE id=?').run(root.id, target, result.id)
    db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,text,status,replied_post_id,spam_score)
      VALUES (?,?,'Known question','drafted',?,0)`).run(target, root.id, result.id)
  }
  return result.id
}

function published(at: string, type: DraftInput['type'] = 'post') {
  const id = draft({ type })
  db.prepare("UPDATE posts SET status='published', published_at=? WHERE id=?").run(at, id)
  return id
}

async function finish<T>(operation: Promise<T>): Promise<T> {
  // Advance just the container settle delay, not the ten-minute cleanup timer.
  await vi.advanceTimersByTimeAsync(30_000)
  return operation
}

function expectNoApi() {
  expect(api.getPublishingLimit).not.toHaveBeenCalled()
  expect(api.createContainer).not.toHaveBeenCalled()
  expect(api.getContainerStatus).not.toHaveBeenCalled()
  expect(api.publishContainer).not.toHaveBeenCalled()
  expect(api.getPost).not.toHaveBeenCalled()
}

beforeEach(() => {
  setSetting('active_hours_start', 0)
  setSetting('active_hours_end', 24)
  setSetting('posts_per_day_max', 10)
  // 쿠팡글은 하루 상한에 따로 더해진다 (2026-12-13, feed-cap.ts) — 상한 검사는 일상글만으로 본다
  setSetting('coupang_every_days', 0)
})

describe('publication preflight', () => {
  it('never substitutes permissive defaults when the configured limits cannot be read', () => {
    const id = draft()
    const post = getPost(id)!
    setSetting('posts_per_day_max', 0)
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql === 'SELECT key, value FROM settings') throw new Error('Synthetic settings read failure')
      return prepare(sql)
    })
    try {
      expect(publicationGate(post)).toMatchObject({ kind: 'wait', message: expect.stringContaining('설정을 읽지 못해') })
      expectNoApi()
    } finally {
      spy.mockRestore()
    }
  })
  it.each(types.flatMap((type) => [
    { type, at: '2026-01-15T00:59:59Z', allowed: false },
    { type, at: '2026-01-15T01:00:00Z', allowed: true },
    { type, at: '2026-01-15T12:59:29Z', allowed: true },
    { type, at: '2026-01-15T13:00:00Z', allowed: false },
  ]))('$type respects KST [10,22) at $at', async ({ type, at, allowed }) => {
    vi.setSystemTime(new Date(at))
    setSetting('active_hours_start', 10)
    setSetting('active_hours_end', 22)
    const id = draft({ type })
    expect(await finish(publishPost(id))).toMatchObject({ ok: allowed })
    expect(getPost(id)).toMatchObject({ status: allowed ? 'published' : 'approved', attempt_count: allowed ? 1 : 0 })
    if (!allowed) expectNoApi()
    else expect(api.publishContainer).toHaveBeenCalledTimes(1)
  })

  it.each(types)('lets a person publish a %s by hand outside the scheduler\'s hours', async (type) => {
    vi.setSystemTime(new Date('2026-01-15T14:30:00Z')) // KST 23:30
    setSetting('active_hours_start', 8)
    setSetting('active_hours_end', 23)
    const scheduled = draft({ type })
    expect(await finish(publishPost(scheduled))).toMatchObject({ ok: false, error: expect.stringContaining('게시 가능 시간') })
    expectNoApi()
    const manual = draft({ type })
    expect(await finish(publishPost(manual, undefined, { manual: true }))).toMatchObject({ ok: true })
    expect(getPost(manual)?.status).toBe('published')
  })

  it.each(types)('holds future %s schedules even for direct manual publish', async (type) => {
    const id = draft({ type, scheduled_at: '2026-01-15T12:01:00Z' })
    expect(dueForPublish(nowIso())).toEqual([])
    expect(await publishPost(id, 0)).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0, content_revision: 0 })
    expectNoApi()
    vi.setSystemTime(new Date('2026-01-15T12:01:00Z'))
    expect(dueForPublish(nowIso()).map((row) => row.id)).toEqual([id])
    expect(await finish(publishPost(id, 0))).toMatchObject({ ok: true })
  })

  it.each(types.flatMap((type) => ['age', 'previous-KST-day'].map((reason) => ({ type, reason }))))(
    'returns stale $type ($reason) to review until explicit current-revision approval', async ({ type, reason }) => {
      vi.setSystemTime(new Date(reason === 'age' ? '2026-01-15T09:59:59Z' : '2026-01-15T14:59:59Z'))
      const checked = nowIso()
      const id = draft({ type, scheduled_at: checked })
      vi.setSystemTime(new Date(reason === 'age' ? '2026-01-15T12:00:00Z' : '2026-01-15T15:00:00Z'))
      const reviewedAt = nowIso()
      expect(await publishPost(id, 0)).toMatchObject({ ok: false, retryable: false })
      expect(getPost(id)).toMatchObject({
        status: 'pending', content_revision: 1, attempt_count: 0, content_checked_at: checked, scheduled_at: checked,
      })
      expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
      expect(approvePost(id, 0)).toMatchObject({ ok: false })
      expectNoApi()
      expect(approvePost(id, 1)).toEqual({ ok: true })
      expect(getPost(id)).toMatchObject({
        status: 'approved', content_revision: 1, content_checked_at: reviewedAt, scheduled_at: null, publish_checked_at: null,
      })
      expect(await finish(publishPost(id, 1))).toMatchObject({ ok: true })
      expect(api.publishContainer).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    { checked: '2026-01-15T10:00:00Z', scheduled: null, review: false },
    { checked: '2026-01-15T09:59:59.999Z', scheduled: null, review: true },
    { checked: '2026-01-14T10:00:00Z', scheduled: '2026-01-15T10:00:00Z', review: false },
    { checked: '2026-01-14T10:00:00Z', scheduled: '2026-01-15T09:59:59.999Z', review: true },
    { checked: '2026-01-15T12:00:00Z', scheduled: '2026-01-14T10:00:00Z', review: false },
  ])('freshness uses the later review or schedule: $checked / $scheduled', ({ checked, scheduled, review }) => {
    const id = draft({ scheduled_at: scheduled })
    db.prepare('UPDATE posts SET content_checked_at=? WHERE id=?').run(checked, id)
    expect(publicationGate(getPost(id)!)).toEqual(review ? { kind: 'review', message: expect.any(String) } : null)
    expectNoApi()
  })

  // A long reply queue keeps human-queued items waiting for hours; that wait must not stop them.
  it.each(types)('does not stop a manually queued %s that waited past the freshness window', (type) => {
    const id = draft({ type })
    db.prepare('UPDATE posts SET content_checked_at=? WHERE id=?').run('2026-01-14T09:00:00Z', id)
    expect(publicationGate(getPost(id)!)).toMatchObject({ kind: 'review' })
    expect(publicationGate(getPost(id)!, undefined, { manual: true })).toBeNull()
    expectNoApi()
  })

  it.each(['2026-01-15T09:59:59Z', '2026-01-15T12:00:00Z'])('legacy NULL freshness falls back to created_at=%s', async (createdAt) => {
    const id = draft()
    db.prepare('UPDATE posts SET content_checked_at=NULL, created_at=?, updated_at=?, publish_checked_at=? WHERE id=?')
      .run(createdAt, nowIso(), nowIso(), id)
    const fresh = createdAt === nowIso()
    expect(await finish(publishPost(id))).toMatchObject({ ok: fresh })
    expect(getPost(id)).toMatchObject({ content_checked_at: null, status: fresh ? 'published' : 'pending', content_revision: fresh ? 0 : 1 })
    if (!fresh) expectNoApi()
  })

  it('creation, editing and reapproval stamp content time independently of scheduler checks', () => {
    const id = draft()
    expect(getPost(id)).toMatchObject({ content_checked_at: '2026-01-15T12:00:00Z', publish_checked_at: null })
    db.prepare('UPDATE posts SET publish_checked_at=? WHERE id=?').run(nowIso(), id)
    vi.setSystemTime(new Date('2026-01-15T12:01:00Z'))
    expect(updateDraft(id, { text: 'Reviewed edit' }, 0)).toEqual({ ok: true })
    expect(getPost(id)).toMatchObject({ content_checked_at: '2026-01-15T12:01:00Z', publish_checked_at: null, content_revision: 1 })
    vi.setSystemTime(new Date('2026-01-15T12:02:00Z'))
    expect(approvePost(id, 1)).toEqual({ ok: true })
    expect(getPost(id)?.content_checked_at).toBe('2026-01-15T12:02:00Z')
    const slot = createDraft({ text: '', scheduled_at: '2026-01-15T13:00:00Z' }, { allowEmpty: true, forceStatus: 'draft' })
    if (!slot.ok) throw new Error(slot.error)
    expect(getPost(slot.id)).toMatchObject({ content_checked_at: null, publish_checked_at: null })
  })

  it('reapproval preserves a future schedule rather than publishing early', async () => {
    const id = draft({ scheduled_at: '2026-01-15T13:00:00Z' })
    expect(updateDraft(id, { text: 'Reviewed future post' }, 0)).toEqual({ ok: true })
    expect(approvePost(id, 1)).toEqual({ ok: true })
    expect(getPost(id)?.scheduled_at).toBe('2026-01-15T13:00:00Z')
    expect(await publishPost(id, 1)).toMatchObject({ ok: false, retryable: true })
    expectNoApi()
  })
})

describe('account and feed limits', () => {
  it.each(types.flatMap((type) => [null, ''].map((fingerprint) => ({ type, fingerprint }))))(
    'unresolved legacy feed with fingerprint=$fingerprint blocks only new $type', async ({ type, fingerprint }) => {
      const legacy = draft()
      db.prepare("UPDATE posts SET status='failed', threads_container_id='legacy-container', container_fingerprint=? WHERE id=?")
        .run(fingerprint, legacy)
      const before = getPost(legacy)
      const id = draft({ type })
      expect(await finish(publishPost(id))).toMatchObject({ ok: type !== 'post' })
      expect(getPost(legacy)).toEqual(before)
      expect(getPost(legacy)?.publication_uncertain).toBe(0)
      expect(getPost(id)).toMatchObject({ status: type === 'post' ? 'approved' : 'published', attempt_count: type === 'post' ? 0 : 1 })
      if (type === 'post') expectNoApi()
      else expect(api.publishContainer).toHaveBeenCalledTimes(1)
    },
  )

  it('excludes a safely published legacy container from the unresolved-feed gate', async () => {
    const legacy = published('2026-01-15T11:00:00Z')
    db.prepare("UPDATE posts SET threads_container_id='legacy-container', threads_media_id='legacy-media' WHERE id=?").run(legacy)
    const before = getPost(legacy)
    expect(before).toMatchObject({ container_fingerprint: null, publication_uncertain: 0 })
    const id = draft()
    expect(await finish(publishPost(id))).toMatchObject({ ok: true })
    expect(getPost(legacy)).toEqual(before)
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).toHaveBeenCalledExactlyOnceWith('container-1')
  })

  it.each(types)('zero feed cap and recent feed only block type=%s', async (type) => {
    published('2026-01-15T11:59:59Z')
    setSetting('posts_per_day_max', 0)
    setSetting('min_gap_minutes', 120)
    const id = draft({ type })
    expect(await finish(publishPost(id, 0))).toMatchObject({ ok: type !== 'post' })
    expect(getPost(id)?.attempt_count).toBe(type === 'post' ? 0 : 1)
    if (type === 'post') expectNoApi()
  })

  it('zero cap blocks even the first feed post without spending attempts', async () => {
    setSetting('posts_per_day_max', 0)
    const id = draft()
    for (let n = 0; n < 4; n++) expect(await publishPost(id, 0)).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0, content_revision: 0 })
    expectNoApi()
  })

  it.each([
    { at: '2026-01-14T14:59:59.999Z', counted: false },
    { at: '2026-01-14T15:00:00Z', counted: true },
    { at: '2026-01-15T00:00:00+09:00', counted: true },
    { at: '2026-01-15T14:59:59.999Z', counted: true },
    { at: '2026-01-15T15:00:00.000Z', counted: false },
    { at: '2026-01-16T00:00:00+09:00', counted: false },
  ])('daily cap counts KST [midnight,next midnight): $at', async ({ at, counted }) => {
    published(at)
    setSetting('posts_per_day_max', 1)
    const id = draft()
    const future = Date.parse(at) > Date.now()
    const result = await finish(publishPost(id, 0))
    expect(result).toMatchObject({ ok: !counted && !future })
    expect(getPost(id)?.attempt_count).toBe(counted || future ? 0 : 1)
    if (counted || future) {
      // Outside today's cap, future-dated history still holds the gap=0 gate.
      expect(result).toMatchObject({ error: expect.stringContaining(counted ? '(1' : '(0') })
      expectNoApi()
    }
  })

  it('lets a post a person publishes by hand go past the daily cap and the minimum gap (2026-12-04)', async () => {
    published(nowIso())
    setSetting('posts_per_day_max', 1)
    setSetting('min_gap_minutes', 120)
    const auto = draft()
    // 스케줄러가 올리는 글은 그대로 막힌다
    expect(await publishPost(auto, 0)).toMatchObject({ ok: false, retryable: true })
    expectNoApi()
    // 사람이 누른 게시는 상한·간격을 넘어 올라간다
    expect(await finish(publishPost(auto, 0, { manual: true }))).toMatchObject({ ok: true })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
  })

  it('still holds a hand-published post while another publication is unresolved', async () => {
    const unknown = draft()
    db.prepare("UPDATE posts SET status='failed', publication_uncertain=1 WHERE id=?").run(unknown)
    const id = draft()
    expect(await publishPost(id, 0, { manual: true })).toMatchObject({ ok: false })
    expectNoApi()
  })

  it('does not count replies, continuations or unposted rows toward feed limits', async () => {
    published(nowIso(), 'reply')
    published(nowIso(), 'self_thread')
    const pending = draft()
    db.prepare("UPDATE posts SET status='pending', published_at=? WHERE id=?").run(nowIso(), pending)
    setSetting('posts_per_day_max', 1)
    setSetting('min_gap_minutes', 120)
    expect(await finish(publishPost(draft()))).toMatchObject({ ok: true })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
  })

  it('orders mixed timestamp formats chronologically and opens the gap at the exact millisecond', async () => {
    published('2026-01-15T20:00:00+09:00') // 11:00 UTC, lexically later but chronologically older.
    published('2026-01-15T11:30:00.500Z')
    setSetting('min_gap_minutes', 30)
    vi.setSystemTime(new Date('2026-01-15T12:00:00.499Z'))
    const id = draft()
    expect(await publishPost(id, 0)).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)?.attempt_count).toBe(0)
    expectNoApi()
    vi.setSystemTime(new Date('2026-01-15T12:00:00.500Z'))
    expect(await finish(publishPost(id, 0))).toMatchObject({ ok: true })
  })

  it('minimum gap spans KST midnight even though the daily counter resets', async () => {
    vi.setSystemTime(new Date('2026-01-15T15:00:00Z'))
    published('2026-01-15T14:59:00Z')
    setSetting('posts_per_day_max', 1)
    setSetting('min_gap_minutes', 30)
    const id = draft()
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: true })
    expectNoApi()
    vi.setSystemTime(new Date('2026-01-15T15:29:00Z'))
    expect(await finish(publishPost(id))).toMatchObject({ ok: true })
  })

  it.each(types)('uncertain feed blocks more feed but permits %s when no publication is running', async (type) => {
    const unknown = draft()
    db.prepare("UPDATE posts SET status='failed', publication_uncertain=1 WHERE id=?").run(unknown)
    const id = draft({ type })
    expect(await finish(publishPost(id))).toMatchObject({ ok: type !== 'post' })
    if (type === 'post') expectNoApi()
  })

  it.each(types)('serializes a running reply against %s even with gap=0', async (type) => {
    const running = draft({ type: 'reply' })
    const first = publishPost(running)
    await vi.advanceTimersByTimeAsync(0)
    expect(getPost(running)).toMatchObject({ status: 'publishing', attempt_count: 1 })
    const id = draft({ type })
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: true })
    expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0 })
    expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(await finish(first)).toMatchObject({ ok: true })
    expect(await finish(publishPost(id))).toMatchObject({ ok: true })
    expect(api.publishContainer).toHaveBeenCalledTimes(2)
  })

  it.each(['cap', 'gap'])('uses successful JS-clock published_at to enforce the next manual %s check', async (limit) => {
    setSetting('posts_per_day_max', limit === 'cap' ? 1 : 10)
    setSetting('min_gap_minutes', limit === 'gap' ? 30 : 0)
    const first = draft()
    const second = draft()
    expect(await finish(publishPost(first))).toMatchObject({ ok: true })
    expect(getPost(first)).toMatchObject({ published_at: '2026-01-15T12:00:30Z', publish_dispatched_at: '2026-01-15T12:00:30Z', publish_checked_at: null })
    expect(await publishPost(second, 0)).toMatchObject({ ok: false, retryable: true })
    expect(getPost(second)).toMatchObject({ status: 'approved', attempt_count: 0 })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
    expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
  })
})

describe('policy changes during asynchronous preparation', () => {
  it.each(['claim', 'presend'].flatMap((stage) => [
    'hours-clock', 'stale-clock', 'KST-day', 'hours-setting', 'cap-setting', 'gap-setting',
    'daily-count', 'recent-feed', 'running-reply', 'unknown-feed', 'legacy-feed', 'future-schedule',
  ].map((change) => ({ stage, change }))))('rechecks $change at $stage without publishing or spending an attempt', async ({ stage, change }) => {
    if (change === 'hours-clock') {
      vi.setSystemTime(new Date('2026-01-15T12:59:00Z'))
      setSetting('active_hours_end', 22)
    }
    if (change === 'KST-day') vi.setSystemTime(new Date('2026-01-15T14:59:00Z'))
    if (change === 'daily-count') setSetting('posts_per_day_max', 1)
    if (change === 'recent-feed') setSetting('min_gap_minutes', 30)
    if (change === 'gap-setting') published('2026-01-15T11:59:00Z')
    const id = draft()
    db.prepare('UPDATE posts SET attempt_count=2 WHERE id=?').run(id)
    const checkedAt = getPost(id)!.content_checked_at
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    if (stage === 'claim') {
      api.getPublishingLimit.mockImplementationOnce(async () => {
        await barrier
        return { quotaUsage: 0, quotaTotal: 250, replyUsage: 0, replyTotal: 1000 }
      })
    } else {
      api.getContainerStatus.mockImplementationOnce(async () => {
        await barrier
        return { status: 'FINISHED' }
      })
    }
    const operation = publishPost(id, 0)
    await vi.advanceTimersByTimeAsync(stage === 'claim' ? 0 : 30_000)
    expect(getPost(id)).toMatchObject({ status: stage === 'claim' ? 'approved' : 'publishing', attempt_count: stage === 'claim' ? 2 : 3 })
    if (change === 'hours-clock') vi.setSystemTime(new Date('2026-01-15T13:00:00Z'))
    if (change === 'stale-clock') vi.setSystemTime(new Date('2026-01-15T14:00:01Z'))
    if (change === 'KST-day') vi.setSystemTime(new Date('2026-01-15T15:00:00Z'))
    if (change === 'hours-setting') setSetting('active_hours_end', 21)
    if (change === 'cap-setting') setSetting('posts_per_day_max', 0)
    if (change === 'gap-setting') setSetting('min_gap_minutes', 30)
    if (change === 'daily-count' || change === 'recent-feed') published(nowIso())
    if (change === 'running-reply') {
      const other = draft({ type: 'reply' })
      db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(other)
    }
    if (change === 'unknown-feed') {
      const other = draft()
      db.prepare("UPDATE posts SET status='failed', publication_uncertain=1 WHERE id=?").run(other)
    }
    if (change === 'legacy-feed') {
      const other = draft()
      db.prepare("UPDATE posts SET status='failed', threads_container_id='legacy-container' WHERE id=?").run(other)
    }
    if (change === 'future-schedule') db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run('2026-01-15T13:00:00Z', id)
    release()
    const review = change === 'stale-clock' || change === 'KST-day'
    expect(await operation).toMatchObject({ ok: false, retryable: !review })
    expect(getPost(id)).toMatchObject({
      status: review ? 'pending' : 'approved', content_revision: review ? 1 : 0,
      attempt_count: 2, content_checked_at: checkedAt, publication_uncertain: 0, threads_media_id: null,
    })
    expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
    expect(api.createContainer).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1)
    expect(api.getContainerStatus).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1)
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(api.getPost).not.toHaveBeenCalled()
    expect(media.markUsed).not.toHaveBeenCalled()
  })
})

describe('transaction and recovery precedence', () => {
  it.each(['claim', 'presend'].flatMap((stage) => ['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED'].map((code) => ({ stage, code }))))(
    '$stage IMMEDIATE transaction handles $code before sending and can retry after restoration', async ({ stage, code }) => {
      const id = draft()
      const before = getPost(id)
      const busy = Object.assign(new Error('Synthetic database contention'), { code })
      const transaction = db.transaction.bind(db)
      let injected = false
      const spy = vi.spyOn(db, 'transaction').mockImplementation((fn) => {
        const tx = transaction(fn)
        // Native transaction properties are read-only; wrap without changing their descriptors.
        return Object.assign(() => tx(), {
          default: tx.default, deferred: tx.deferred, exclusive: tx.exclusive,
          immediate: () => {
            // Target the sending phase, not the number of unrelated bookkeeping transactions.
            if (!injected && (stage === 'claim' || api.getContainerStatus.mock.calls.length > 0)) {
              injected = true
              throw busy
            }
            return tx.immediate()
          },
        })
      })
      try {
        await finish(expect(publishPost(id)).resolves.toMatchObject({ ok: false, retryable: true }))
        // Pre-send failure now commits failure state and reservation release together.
        expect(injected).toBe(true)
        expect(db.inTransaction).toBe(false)
        expect(getPost(id)).toMatchObject({ status: 'approved', publication_uncertain: 0, content_revision: 0, attempt_count: stage === 'claim' ? 0 : 1 })
        if (stage === 'claim') expect(getPost(id)).toEqual(before)
        else expect(getPost(id)).toMatchObject({ threads_container_id: 'container-1', container_fingerprint: expect.any(String) })
        expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
        expect(api.createContainer).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1)
        expect(api.getContainerStatus).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1)
        expect(api.publishContainer).not.toHaveBeenCalled()
        expect(api.getPost).not.toHaveBeenCalled()
        expect(media.markUsed).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
      }
      expect(await finish(publishPost(id))).toMatchObject({ ok: true })
      expect(getPost(id)).toMatchObject({ status: 'published', attempt_count: stage === 'claim' ? 1 : 2 })
      expect(api.createContainer).toHaveBeenCalledTimes(1)
      expect(api.publishContainer).toHaveBeenCalledExactlyOnceWith('container-1')
    },
  )

  it('a busy error after the publish request is sent remains uncertain, not an automatic retry', async () => {
    const id = draft()
    api.publishContainer.mockRejectedValueOnce(Object.assign(new Error('Synthetic lost response'), { code: 'SQLITE_BUSY' }))
    expect(await finish(publishPost(id))).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
    expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1, attempt_count: 1 })
    expect(await publishPost(id)).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
    expect(api.getPost).not.toHaveBeenCalled()
  })

  it.each(['recovery', 'lost-ownership'])('presend checks %s before an outside-hours policy wait', async (change) => {
    setSetting('active_hours_end', 22)
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'))
    const id = draft()
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    api.getContainerStatus.mockImplementationOnce(async () => {
      await barrier
      return { status: 'FINISHED' }
    })
    const operation = publishPost(id)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(getPost(id)).toMatchObject({ status: 'publishing', attempt_count: 1, publication_uncertain: 0 })
    // SQLite's wall clock is not faked; timestamp the in-flight fixture before recovery.
    db.prepare('UPDATE posts SET updated_at=? WHERE id=?').run(nowIso(), id)
    vi.setSystemTime(new Date('2026-01-15T13:00:00Z'))
    if (change === 'recovery') expect(recoverStuckPublishing()).toBe(1)
    else db.prepare("UPDATE posts SET status='pending', content_revision=content_revision+1 WHERE id=?").run(id)
    const protectedRow = getPost(id)
    expect(publicationGate(protectedRow!)).toMatchObject({ kind: 'wait' })
    release()
    const result = await operation
    expect(result).toMatchObject({ ok: false, retryable: false })
    if (change === 'recovery') {
      expect(result).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
      expect(getPost(id)).toMatchObject({ status: 'failed', publication_uncertain: 1, attempt_count: 1 })
      expect(approvePost(id)).toEqual({ ok: false, error: UNCERTAIN_PUBLICATION })
    } else expect(getPost(id)).toEqual(protectedRow)
    expect(await publishPost(id)).toMatchObject({ ok: false, retryable: false })
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.getContainerStatus).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).not.toHaveBeenCalled()
    expect(api.getPost).not.toHaveBeenCalled()
    expect(media.markUsed).not.toHaveBeenCalled()
  })

  it.each(['uncertain', 'revision', 'deleted'])('failed deferral CAS rereads %s state and returns non-retryable', async (change) => {
    const id = draft({ scheduled_at: '2026-01-15T13:00:00Z' })
    const prepare = db.prepare.bind(db)
    let intercepted = false
    let protectedRow: ReturnType<typeof getPost>
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (!intercepted && sql.includes('UPDATE posts SET error=@message')) {
        intercepted = true
        if (change === 'uncertain') prepare("UPDATE posts SET status='failed', publication_uncertain=1 WHERE id=?").run(id)
        if (change === 'revision') prepare('UPDATE posts SET content_revision=content_revision+1 WHERE id=?').run(id)
        if (change === 'deleted') prepare('DELETE FROM posts WHERE id=?').run(id)
        protectedRow = getPost(id)
      }
      return prepare(sql)
    })
    try {
      const result = await publishPost(id, 0)
      expect(intercepted).toBe(true)
      expect(result).toMatchObject({ ok: false, retryable: false })
      if (change === 'uncertain') expect(result).toEqual({ ok: false, retryable: false, error: UNCERTAIN_PUBLICATION })
      expect(getPost(id)).toEqual(protectedRow)
      expectNoApi()
    } finally {
      spy.mockRestore()
    }
  })
})

it('schedule form rejects two slots 60 minutes apart in [08:00,09:00), but accepts 59 without partial writes', async () => {
  const form = new FormData()
  form.set('version', scheduleEditVersion(getSettings()))
  for (const [key, value] of Object.entries({
    posts_per_day_min: '2', posts_per_day_max: '2', active_hours_start: '8', active_hours_end: '9',
    min_gap_minutes: '60', reply_check_interval_min: '60', media_every_days: '3', media_count: '4', question_every_days: '3', question_count: '2', crew_every_days: '3', crew_count: '2', coupang_every_days: '0', coupang_count: '3', shari_every_days: '2', shari_count: '1', cabin_every_days: '2', cabin_count: '1',
    auto_publish: 'off', image_variation_enabled: 'on', image_variation_prompt: 'Synthetic variation instruction',
    media_screen_enabled: 'on', media_screen_extra_rules: 'Synthetic screening instruction',
    reply_auto_draft: 'on', reply_auto_publish: 'off', reply_lookback_days: '7',
    reply_gap_min_minutes: '2', reply_gap_max_minutes: '4',
  })) form.set(key, value)
  const before = db.prepare('SELECT * FROM settings ORDER BY key').all()
  expect(await saveSchedule(null, form)).toMatchObject({ ok: false })
  expect(db.prepare('SELECT * FROM settings ORDER BY key').all()).toEqual(before)
  form.set('min_gap_minutes', '59')
  expect(await saveSchedule(null, form)).toMatchObject({ ok: true })
  expect(getSettings()).toMatchObject({
    posts_per_day_min: 2, posts_per_day_max: 2, active_hours_start: 8, active_hours_end: 9,
    min_gap_minutes: 59, reply_check_interval_min: 60, media_every_days: 3, media_count: 4, question_every_days: 3, question_count: 2, crew_every_days: 3, crew_count: 2, coupang_every_days: 0, coupang_count: 3, shari_every_days: 2, shari_count: 1, cabin_every_days: 2, cabin_count: 1,
    auto_publish: false, image_variation_enabled: true, image_variation_prompt: 'Synthetic variation instruction',
    media_screen_enabled: true, media_screen_extra_rules: 'Synthetic screening instruction',
    reply_auto_draft: true, reply_auto_publish: false, reply_lookback_days: 7,
    reply_gap_min_minutes: 2, reply_gap_max_minutes: 4,
  })
  // 쿠팡글 하루 몫도 시간대에 들어가야 한다 (2026-12-13 대개편) — 일상글 2 + 쿠팡 1 = 3개는 59분 간격으로 못 놓는다
  form.set('version', scheduleEditVersion(getSettings()))
  form.set('coupang_every_days', '1'); form.set('coupang_count', '1')
  expect(await saveSchedule(null, form)).toMatchObject({ ok: false, message: expect.stringContaining('최대 2개') })
  expectNoApi()
})

it('adds the daily coupang share on top of the everyday-post cap (2026-12-13)', async () => {
  setSetting('posts_per_day_max', 0)
  setSetting('coupang_every_days', 1); setSetting('coupang_count', 1)
  setSetting('min_gap_minutes', 0)
  const first = draft()
  expect(await finish(publishPost(first, 0))).toMatchObject({ ok: true })
  const second = draft()
  expect(await finish(publishPost(second, 0))).toMatchObject({ ok: false, error: expect.stringContaining('상한(1개)') })
})

describe('bounded publisher fairness', () => {
  it.each([
    '2026-01-15T12:00:00Z',
    '2026-01-15T21:00:00+09:00',
    '2026-01-15T07:00:00-05:00',
    '2026-01-15 12:00:00',
    '2026-01-15T12:00:00.000Z',
  ])('treats equivalent due and current timestamps numerically: %s', (now) => {
    const ids = [
      '2026-01-15T12:00:00Z',
      '2026-01-15T21:00:00+09:00',
      '2026-01-15T07:00:00-05:00',
      '2026-01-15 12:00:00',
      '2026-01-15T12:00:00.000Z',
    ].map((at) => {
      const id = draft()
      db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(at, id)
      return id
    })
    expect(dueForPublish(now, 50).map((row) => row.id)).toEqual(ids)
    expect(dueForPublish(now, 2).map((row) => row.id)).toEqual(ids.slice(0, 2))
    expectNoApi()
  })

  it.each([
    '2026-01-15T12:00:00.500Z',
    '2026-01-15T21:00:00.500+09:00',
    '2026-01-15 12:00:00.500',
  ])('opens due eligibility at the exact millisecond for %s', (scheduled) => {
    const id = draft()
    db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(scheduled, id)
    for (const delta of [-1, 0, 1]) {
      const now = new Date(Date.parse('2026-01-15T12:00:00.500Z') + delta)
      expect(dueForPublish(now.toISOString()).map((row) => row.id)).toEqual(delta < 0 ? [] : [id])
      expect(publicationGate(getPost(id)!, now)).toEqual(delta < 0 ? { kind: 'wait', message: expect.any(String) } : null)
    }
    expectNoApi()
  })

  it.each(['scheduled_at', 'created_at', 'publish_checked_at'])('orders %s numerically with equivalent ID ties and millisecond differences', (column) => {
    const ids = [
      '2026-01-15T11:00:00.501Z',
      '2026-01-15T20:00:00.500+09:00',
      '2026-01-15 11:00:00.500',
      '2026-01-15T11:00:00.500Z',
      '2026-01-15T11:00:00.5Z',
      '2026-01-15T20:00:00.499+09:00',
    ].map((at) => {
      const id = draft()
      db.prepare(`UPDATE posts SET ${column}=? WHERE id=?`).run(at, id)
      return id
    })
    const expected = [ids[5], ids[1], ids[2], ids[3], ids[4], ids[0]]
    if (column === 'publish_checked_at') expected.unshift(draft())
    expect(dueForPublish(new Date().toISOString(), 50).map((row) => row.id)).toEqual(expected)
    expect(dueForPublish(new Date().toISOString()).map((row) => row.id)).toEqual(expected.slice(0, 5))
    expectNoApi()
  })

  it.each([null, '2026-01-15T21:00:00+09:00', 'not-a-date', ''])('preserves status, attempt, generation and uncertainty gates for schedule %s', (scheduled) => {
    const ids = Array.from({ length: 6 }, () => draft())
    for (const id of ids) db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(scheduled, id)
    db.prepare("UPDATE posts SET status='pending' WHERE id=?").run(ids[0])
    db.prepare("UPDATE posts SET status='publishing' WHERE id=?").run(ids[1])
    db.prepare('UPDATE posts SET attempt_count=3 WHERE id=?').run(ids[2])
    db.prepare("UPDATE posts SET generation_token='in-progress' WHERE id=?").run(ids[3])
    db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(ids[4])
    db.prepare('UPDATE posts SET attempt_count=2 WHERE id=?').run(ids[5])
    expect(dueForPublish(new Date().toISOString(), 50).map((row) => row.id)).toEqual([ids[5]])
    expectNoApi()
  })

  it.each(types.flatMap((type) => ['not-a-date', '9999-99-99T99:99:99Z', '', '   '].map((scheduled) => ({ type, scheduled }))))(
    'surfaces invalid $type schedule "$scheduled" for review without API calls', async ({ type, scheduled }) => {
      const id = draft({ type })
      // Persist malformed legacy values directly, without input normalization.
      db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(scheduled, id)
      expect(dueForPublish(new Date().toISOString()).map((row) => row.id)).toEqual([id])
      expect(publicationGate(getPost(id)!)).toMatchObject({ kind: 'review' })
      await publishDue()
      expect(getPost(id)).toMatchObject({
        status: 'pending', scheduled_at: scheduled, content_revision: 1, attempt_count: 0,
        publication_uncertain: 0, threads_container_id: null, threads_media_id: null,
        error: expect.stringContaining('시각을 확인할 수 없습니다'),
      })
      expect(dueForPublish(new Date().toISOString())).toEqual([])
      expectNoApi()
    },
  )

  it('orders unchecked first, then last checked, schedule-or-creation, and ID; excludes future slots', () => {
    const ids = Array.from({ length: 7 }, () => draft())
    const stamp = db.prepare('UPDATE posts SET created_at=?, scheduled_at=?, publish_checked_at=? WHERE id=?')
    stamp.run('2026-01-15T11:00:00Z', null, null, ids[0])
    stamp.run('2026-01-15T09:00:00Z', '2026-01-15T11:00:00Z', null, ids[1])
    stamp.run('2026-01-15T11:30:00Z', '2026-01-15T10:00:00Z', null, ids[2])
    stamp.run('2026-01-15T08:00:00Z', null, '2026-01-15T11:59:00Z', ids[3])
    stamp.run('2026-01-15T11:00:00Z', null, '2026-01-15T11:58:00Z', ids[4])
    stamp.run('2026-01-15T10:00:00Z', null, '2026-01-15T11:58:00Z', ids[5])
    stamp.run('2026-01-15T08:00:00Z', '2026-01-15T12:01:00Z', null, ids[6])
    expect(dueForPublish(nowIso(), 50).map((row) => row.id)).toEqual([ids[2], ids[0], ids[1], ids[5], ids[4], ids[3]])
    expect(dueForPublish(nowIso(), 3).map((row) => row.id)).toEqual([ids[2], ids[0], ids[1]])
    expectNoApi()
  })

  it('seven held images allow ready text through by cycle three, inspecting only three candidates per cycle', async () => {
    const images = Array.from({ length: 7 }, (_, n) => {
      const id = draft({ text: `Image ${n}`, media_type: 'IMAGE', scheduled_at: `2026-01-15T11:0${n}:00Z` })
      const path = `/synthetic-only/fair-${n}.jpg`
      db.prepare("INSERT INTO media_assets (id, filename, path, kind, status, screen_state, used_by_post_id) VALUES (?, ?, ?, 'image', 'reserved', 'passed', ?)")
        .run(n + 1, `fair-${n}.jpg`, path, id)
      db.prepare("INSERT INTO post_media (post_id, kind, local_path) VALUES (?, 'image', ?)").run(id, path)
      return id
    })
    const text = draft({ text: 'Ready behind seven images', scheduled_at: '2026-01-15T11:07:00Z' })
    const future = draft({ scheduled_at: '2026-01-15T13:00:00Z' })
    for (let cycle = 0; cycle < 3; cycle++) {
      vi.setSystemTime(new Date(`2026-01-15T12:0${cycle * 2}:00Z`))
      const candidates = dueForPublish(nowIso(), 3).map((row) => row.id)
      expect(candidates).toEqual(cycle < 2 ? images.slice(cycle * 3, cycle * 3 + 3) : [images[6], text, images[0]])
      const calls = media.blockedAttachmentReason.mock.calls.length
      await finish(publishDue())
      expect(media.blockedAttachmentReason.mock.calls.slice(calls)).toEqual(candidates.map((id) => [id]))
      expect(getPost(text)?.status).toBe(cycle < 2 ? 'approved' : 'published')
      for (const id of images) expect(getPost(id)).toMatchObject({ status: 'approved', attempt_count: 0, content_checked_at: '2026-01-15T12:00:00Z' })
    }
    expect(getPost(future)).toMatchObject({ status: 'approved', attempt_count: 0, publish_checked_at: null })
    expect(media.enqueueVariation.mock.calls).toEqual(images.map((_, n) => [n + 1]))
    expect(media.isVariationQueued).toHaveBeenCalledTimes(8)
    expect(api.getPublishingLimit).toHaveBeenCalledTimes(1)
    expect(api.createContainer).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).toHaveBeenCalledTimes(1)
    expect(api.published).toEqual([{ containerId: 'container-1', text: 'Ready behind seven images' }])
    expect(media.markUsed).toHaveBeenCalledExactlyOnceWith(text)
  })
})
