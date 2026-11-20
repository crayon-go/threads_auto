import { describe, expect, it, vi } from 'vitest'
import { db } from './setup'

vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const { refreshOvernightReplies, todayOpenedAt } = await import('@/lib/services/reply-freshness')
const { requestPublish, settleBackgroundWork } = await import('@/lib/services/background-work')
const { getPost } = await import('@/lib/services/queue')
const { setSettings } = await import('@/lib/settings')

// setup 의 가짜 시각: 2026-01-15T12:00:00Z = 한국 21:00. 게시 가능 시간 8~23시면 오늘 열린 때는 2026-01-14T23:00Z
function aiReply(createdAt: string, threadId: string) {
  db.prepare("INSERT INTO incoming_replies(threads_reply_id,text,status,is_reply_owned_by_me,spam_score) VALUES (?,'잘자','drafted',0,0)").run(threadId)
  const id = Number(db.prepare(`INSERT INTO posts(type,status,text,generated_by,reply_to_threads_id,content_checked_at,created_at)
    VALUES ('reply','approved','고마워 나도 이제 자러 갈게','ai',?,?,?)`).run(threadId, createdAt, createdAt).lastInsertRowid)
  db.prepare('UPDATE incoming_replies SET replied_post_id=? WHERE threads_reply_id=?').run(id, threadId)
  return id
}

describe('replies fit the time they go up', () => {
  it('knows when today opened, and that it is closed at night', () => {
    setSettings({ active_hours_start: 8, active_hours_end: 23 })
    expect(todayOpenedAt()).toBe('2026-01-14T23:00:00Z')
    setSettings({ active_hours_start: 8, active_hours_end: 20 })
    expect(todayOpenedAt()).toBeNull()
  })

  it('cancels an AI reply written before today opened and puts the comment back to be drafted again', () => {
    setSettings({ active_hours_start: 8, active_hours_end: 23 })
    const night = aiReply('2026-01-14T14:30:00Z', 'night') // 어젯밤 23:30
    const fresh = aiReply('2026-01-15T11:00:00Z', 'fresh') // 오늘 20:00
    expect(refreshOvernightReplies()).toBe(1)
    expect(getPost(night)).toMatchObject({ status: 'rejected' })
    expect(db.prepare("SELECT status, replied_post_id FROM incoming_replies WHERE threads_reply_id='night'").get()).toEqual({ status: 'new', replied_post_id: null })
    expect(getPost(fresh)).toMatchObject({ status: 'approved' })
  })

  it('redrafts an automatic reply that went stale while waiting, without asking a person', async () => {
    const { STALE_REVIEW_MESSAGE } = await import('@/lib/services/publication-policy')
    setSettings({ active_hours_start: 8, active_hours_end: 23, reply_auto_draft: true, reply_auto_publish: true })
    const stale = aiReply('2026-01-15T00:10:00Z', 'stale') // 오늘 09:10
    const flagged = aiReply('2026-01-15T00:20:00Z', 'flagged')
    db.prepare("UPDATE posts SET status='pending', error=? WHERE id=?").run(STALE_REVIEW_MESSAGE, stale)
    db.prepare("UPDATE posts SET status='pending', error='검토 필요: 확인하지 못한 내용' WHERE id=?").run(flagged)
    expect(refreshOvernightReplies()).toBe(1)
    expect(getPost(stale)).toMatchObject({ status: 'rejected' })
    expect(db.prepare("SELECT status, replied_post_id FROM incoming_replies WHERE threads_reply_id='stale'").get()).toEqual({ status: 'new', replied_post_id: null })
    expect(getPost(flagged)).toMatchObject({ status: 'pending' })
  })

  it('leaves a stale reply for a person when replies are not published automatically', async () => {
    const { STALE_REVIEW_MESSAGE } = await import('@/lib/services/publication-policy')
    setSettings({ active_hours_start: 8, active_hours_end: 23, reply_auto_draft: true, reply_auto_publish: false })
    const stale = aiReply('2026-01-15T00:10:00Z', 'manual')
    db.prepare("UPDATE posts SET status='pending', error=? WHERE id=?").run(STALE_REVIEW_MESSAGE, stale)
    expect(refreshOvernightReplies()).toBe(0)
    expect(getPost(stale)).toMatchObject({ status: 'pending' })
  })

  it('does not post a queued automatic reply written before today opened', async () => {
    setSettings({ active_hours_start: 8, active_hours_end: 23 })
    const night = aiReply('2026-01-14T14:30:00Z', 'night-q')
    requestPublish(night, getPost(night)!.content_revision, { auto: true })
    await settleBackgroundWork()
    expect(getPost(night)).toMatchObject({ status: 'approved' })
    expect(getPost(night)?.publish_requested_at).not.toBeNull()
  })
})
