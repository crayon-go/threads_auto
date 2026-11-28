import { describe, expect, it, vi } from 'vitest'
import { db } from './setup'

vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const { postStage, scheduleOverview } = await import('@/lib/services/schedule-overview')
const { setSettings } = await import('@/lib/settings')

// setup 의 가짜 시각: 2026-01-15T12:00:00Z = 한국 21:00
const insert = (fields: Record<string, unknown>) => {
  const keys = Object.keys(fields)
  return Number(db.prepare(`INSERT INTO posts(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(fields)).lastInsertRowid)
}

describe('schedule overview', () => {
  it('shows today’s target, what went up, what waits and what the next step is', () => {
    setSettings({ last_planned_date: '2026-01-15', last_planned_target: 3, reply_check_interval_min: 60, last_reply_check_at: '2026-01-15T11:30:00Z' })
    const done = insert({ type: 'post', status: 'published', text: '아침 글', published_at: '2026-01-15T00:00:00Z' })
    const waiting = insert({ type: 'post', status: 'pending', text: '승인 기다리는 글', scheduled_at: '2026-01-15T12:30:00Z' })
    const slot = insert({ type: 'post', status: 'draft', text: '', kind: 'coupang', scheduled_at: '2026-01-15T13:30:00Z' })
    insert({ type: 'post', status: 'published', text: '어제 글', published_at: '2026-01-14T10:00:00Z' })
    db.prepare("INSERT INTO incoming_replies(threads_reply_id,root_post_id,text,author_username,is_reply_owned_by_me) VALUES ('c1',?,'좋아요','kim',0)").run(done)
    insert({ type: 'reply', status: 'published', text: '고마워요', reply_to_threads_id: 'c1', published_at: '2026-01-15T05:00:00Z' })

    const o = scheduleOverview()
    expect(o).toMatchObject({ planned: true, target: 3, waiting: { posts: 1, replies: 0, publishQueue: 0 } })
    expect(o.posts.map((p) => [p.id, p.coupang])).toEqual([[done, false], [waiting, false], [slot, true]])
    expect(o.replies).toEqual([expect.objectContaining({ author: 'kim', comment: '좋아요', reply: '고마워요' })])
    expect(o.nextReplyCheck).toBe('2026-01-15T12:30:00.000Z')
    expect(o.posts.map((p) => postStage(p).label)).toEqual(['게시됨', '승인 대기 — 승인해야 올라갑니다', '30분 전에 상품을 고르고 글을 씁니다'])
  })

  it('tells text and photo normal posts apart, and leaves an unwritten slot undecided (2026-11-24)', async () => {
    const text = insert({ type: 'post', status: 'published', text: '글만', media_type: 'TEXT', published_at: '2026-01-15T00:00:00Z' })
    const photo = insert({ type: 'post', status: 'published', text: '사진 글', media_type: 'IMAGE', published_at: '2026-01-15T01:00:00Z' })
    const video = insert({ type: 'post', status: 'approved', text: '영상 글', media_type: 'VIDEO', scheduled_at: '2026-01-15T12:30:00Z' })
    const slot = insert({ type: 'post', status: 'draft', text: '', media_type: 'TEXT', scheduled_at: '2026-01-15T13:30:00Z' })
    const o = scheduleOverview()
    expect(o.posts.map((p) => [p.id, p.media])).toEqual([[text, 'text'], [photo, 'image'], [video, 'video'], [slot, null]])
    const { postKindName } = await import('../src/app/schedule/post-kind')
    expect(o.posts.map(postKindName)).toEqual(['일반(글)', '일반(사진)', '일반(영상)', '일반(미정)'])
    expect(postKindName({ coupang: true, series: false, media: 'text' })).toBe('쿠팡글')
    expect(postKindName({ coupang: false, series: false, cabin: true, media: 'text' })).toBe('기내 TMI')
  })

  it('shows a planned photo slot as a photo post before it is written (2026-11-28)', () => {
    const photo = insert({ type: 'post', status: 'draft', text: '', media_type: 'TEXT', slot_plan: '["photo","question"]', scheduled_at: '2026-01-15T12:30:00Z' })
    const text = insert({ type: 'post', status: 'draft', text: '', media_type: 'TEXT', slot_plan: '["crew"]', scheduled_at: '2026-01-15T13:00:00Z' })
    const legacy = insert({ type: 'post', status: 'draft', text: '', media_type: 'TEXT', scheduled_at: '2026-01-15T13:30:00Z' })
    expect(scheduleOverview().posts.map((p) => [p.id, p.media])).toEqual([[photo, 'image'], [text, 'text'], [legacy, null]])
  })

  it('reads the target from the planner log for a plan made before the target was saved', () => {
    setSettings({ last_planned_date: '2026-01-15', last_planned_target: -1 })
    db.prepare("INSERT INTO activity_log(level,category,message) VALUES ('info','scheduler','오늘(2026-01-15) 게시 계획 4개: 기존 0개, 새 예약 4개')").run()
    expect(scheduleOverview().target).toBe(4)
    setSettings({ last_planned_date: '2026-01-14' })
    expect(scheduleOverview()).toMatchObject({ planned: false, target: null })
  })

  it('shows a past day — its own posts, replies and activity, with the target from that day\'s plan log', () => {
    // 가짜 시각은 2026-01-15. 어제(01-14) 를 본다
    db.prepare("INSERT INTO activity_log(level,category,message,at) VALUES ('info','scheduler','오늘(2026-01-14) 게시 계획 3개: 기존 0개, 새 예약 3개','2026-01-13T15:00:05Z')").run()
    db.prepare("INSERT INTO activity_log(level,category,message,at) VALUES ('info','publisher','게시 성공 (#1)','2026-01-14T03:00:00Z')").run()
    db.prepare("INSERT INTO activity_log(level,category,message,at) VALUES ('info','publisher','게시 성공 (#2)','2026-01-15T03:00:00Z')").run()
    db.prepare("INSERT INTO posts(type,status,text,published_at) VALUES ('post','published','어제 글','2026-01-14T03:00:00Z')").run()
    const o = scheduleOverview(undefined, { dayKey: '2026-01-14' })
    expect(o).toMatchObject({ dayKey: '2026-01-14', isToday: false, planned: true, target: 3 })
    expect(o.posts.map((p) => p.text)).toEqual(['어제 글'])
    expect(o.activity.map((a) => a.message)).toEqual(['게시 성공 (#1)', '오늘(2026-01-14) 게시 계획 3개: 기존 0개, 새 예약 3개'])
    expect(scheduleOverview().isToday).toBe(true)
  })

  it('says how many automatic replies are waiting for the morning when the posting hours are over', () => {
    // 가짜 시각은 한국 21:00 — 게시 가능 시간을 9~10시로 두면 지금은 닫혀 있다
    setSettings({ active_hours_start: 9, active_hours_end: 10 })
    insert({ type: 'reply', status: 'approved', text: '답글', publish_requested_at: '2026-01-15T11:00:00Z', publish_request_auto: 1 })
    insert({ type: 'reply', status: 'approved', text: '사람이 누른 답글', publish_requested_at: '2026-01-15T11:01:00Z', publish_request_auto: 0 })
    const o = scheduleOverview()
    expect(o.held).toEqual({ replies: 1, resumeAt: '2026-01-16T00:00:00.000Z' })
    setSettings({ active_hours_start: 8, active_hours_end: 23 })
    expect(scheduleOverview().held).toEqual({ replies: 0, resumeAt: null })
  })
})
