import { beforeEach, describe, expect, it, vi } from 'vitest'
import { draftNow, writeReplyAction } from '../src/app/replies/actions'
import { draftPendingReplies, draftReplyFor, getReply, ignoreReply, listRepliesForView, resetReply } from '../src/lib/services/reply-monitor'
import { approvePost, createDraft } from '@/lib/services/composer'
import { generateReplyText } from '@/lib/services/content-generator'
import { getPost, listPosts } from '@/lib/services/queue'
import { setSetting } from '@/lib/settings'
import { getPersona } from '@/lib/services/persona'
import { settleBackgroundWork } from '@/lib/services/background-work'
import { api, db } from './setup'

vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: vi.fn() }))
// The action uses the blocked alias; forward only its draft call to the real service.
vi.mock('@/lib/services/reply-monitor', async () => {
  const { draftReplyFor, draftRequestedReply, saveManualReply } = await import('../src/lib/services/reply-monitor')
  return { draftReplyFor: vi.fn(draftReplyFor), draftRequestedReply: vi.fn(draftRequestedReply), saveManualReply }
})
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

const generated = { ok: true, text: 'Synthetic reply text', mocked: false } as const
const generate = vi.mocked(generateReplyText)

beforeEach(() => {
  generate.mockReset().mockResolvedValue(generated)
})

function incoming() {
  const root = createDraft({ text: 'Synthetic root' }, { forceStatus: 'approved' })
  if (!root.ok) throw new Error(root.error)
  db.prepare("UPDATE posts SET status='published', threads_media_id='synthetic-root' WHERE id=?")
    .run(root.id)
  const row = db.prepare(`INSERT INTO incoming_replies
    (threads_reply_id, root_post_id, text, author_username, hide_status, spam_score)
    VALUES ('synthetic-reply', ?, 'Synthetic question', 'synthetic-user', 'NOT_HUSHED', 0)`)
    .run(root.id)
  return Number(row.lastInsertRowid)
}

function replies() {
  return listPosts().filter((post) => post.type === 'reply')
}

function deferredGeneration() {
  let resolve!: (value: typeof generated) => void
  const promise = new Promise<typeof generated>((done) => { resolve = done })
  generate.mockImplementationOnce(() => promise)
  return () => resolve(generated)
}

describe('manual reply approval protection', () => {
  function form(id: number, text = 'Human reply') {
    const reply = getReply(id)!
    const draft = reply.replied_post_id ? getPost(reply.replied_post_id) : null
    const data = new FormData()
    for (const [key, value] of Object.entries({ reply_id: String(id), text, reply_text: reply.text ?? '',
      draft_id: draft ? String(draft.id) : '', revision: draft ? String(draft.content_revision) : '' })) data.set(key, value)
    return data
  }

  it('holds unknown reply output across two automatic ticks until an explicit reset and retry', async () => {
    setSetting('auto_publish', true)
    const id = incoming()
    generate.mockResolvedValueOnce({ ok: false, error: 'Synthetic lost output', outcome: 'unknown' })
    const first = await draftPendingReplies()
    const postId = getReply(id)!.replied_post_id!
    expect(first).toEqual([expect.objectContaining({ ok: false, postId: expect.any(Number), error: expect.stringContaining('unknown') })])
    expect(getReply(id)).toMatchObject({ status: 'drafted', replied_post_id: postId })
    expect(getPost(postId)).toMatchObject({ text: '', status: 'pending', type: 'reply', publication_uncertain: 0,
      threads_container_id: null, error: expect.stringContaining('자동 재시도') })
    expect(approvePost(postId)).toMatchObject({ ok: false })
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(await draftPendingReplies()).toEqual([])
    expect(generate).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).not.toHaveBeenCalled()

    expect(resetReply(id)).toMatchObject({ ok: true })
    expect(getPost(postId)?.status).toBe('rejected')
    expect(getReply(id)).toMatchObject({ status: 'new', replied_post_id: null })
    expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: true })
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('surfaces an invalid-output inspection hold that a human can fill without another AI call', async () => {
    setSetting('auto_publish', true)
    const id = incoming()
    generate.mockResolvedValueOnce({ ok: false, error: 'Synthetic invalid output', outcome: 'invalid_output' })
    // 버튼은 대기열에 넣고 바로 끝난다. 결과는 서버가 만든 뒤 댓글에 남는다
    expect(await draftNow(id)).toMatchObject({ ok: true, message: expect.stringContaining('만들고 있습니다') })
    await settleBackgroundWork()
    expect(getReply(id)).toMatchObject({ draft_outcome: 'failed', draft_error: expect.stringContaining('invalid_output'), draft_requested_at: null })
    const postId = getReply(id)!.replied_post_id!
    expect(getPost(postId)).toMatchObject({ text: '', status: 'pending', publication_uncertain: 0 })
    expect(await draftPendingReplies()).toEqual([])
    expect(await writeReplyAction(null, form(id, 'Human replacement'))).toMatchObject({ ok: true, postId })
    expect(getPost(postId)).toMatchObject({ text: 'Human replacement', status: 'pending', generated_by: null, error: null })
    expect(generate).toHaveBeenCalledTimes(1)
    expect(api.publishContainer).not.toHaveBeenCalled()
  })

  it('does not create an unknown-output inspection hold after a concurrent ignore', async () => {
    const id = incoming()
    let finish!: () => void
    generate.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: false, error: 'Synthetic lost output', outcome: 'unknown' })
    }))
    const pending = draftReplyFor(id)
    expect(ignoreReply(id)).toMatchObject({ ok: true })
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(getReply(id)).toMatchObject({ status: 'ignored', replied_post_id: null })
    expect(replies()).toEqual([])
    expect(await draftPendingReplies()).toEqual([])
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('stores human replies pending without AI and rejects replay of an outdated new-draft form', async () => {
    setSetting('auto_publish', true)
    const id = incoming()
    const data = form(id)
    const saved = await writeReplyAction(null, data)
    expect(saved).toMatchObject({ ok: true, postId: expect.any(Number) })
    expect(getPost(saved.postId!)).toMatchObject({ status: 'pending', text: 'Human reply', generated_by: null })
    expect(await writeReplyAction(null, data)).toMatchObject({ ok: false })
    expect(replies()).toHaveLength(1)
    expect(generate).not.toHaveBeenCalled()
    expect(listRepliesForView(1, id)[0]).toMatchObject({ id, draft_revision: 0 })
  })

  it('edits an approved human draft back to pending, without accepting stale revisions', async () => {
    const id = incoming()
    const saved = await writeReplyAction(null, form(id))
    const edit = form(id, 'Edited human reply')
    db.prepare("UPDATE posts SET status='approved' WHERE id=?").run(saved.postId)
    expect(await writeReplyAction(null, edit)).toMatchObject({ ok: true, postId: saved.postId })
    expect(getPost(saved.postId!)).toMatchObject({ text: 'Edited human reply', status: 'pending', content_revision: 1 })
    expect(await writeReplyAction(null, edit)).toMatchObject({ ok: false })
    expect(replies()).toHaveLength(1)
  })

  // Browsers encode form newlines as CRLF; Threads may also store a CR in the comment itself.
  it.each(['첫 줄\n둘째 줄', '첫 줄\r\n둘째 줄'])('saves edits to a multi-line comment submitted with CRLF (%j)', async (stored) => {
    const id = incoming()
    db.prepare('UPDATE incoming_replies SET text=? WHERE id=?').run(stored, id)
    const crlf = (data: FormData) => {
      for (const key of ['text', 'reply_text']) data.set(key, String(data.get(key)).replace(/\r?\n/g, '\r\n'))
      return data
    }
    const saved = await writeReplyAction(null, crlf(form(id, '답글\n둘째 줄')))
    expect(saved).toMatchObject({ ok: true })
    expect(await writeReplyAction(null, crlf(form(id, '고친 답글\n둘째 줄')))).toMatchObject({ ok: true, postId: saved.postId })
    expect(getPost(saved.postId!)).toMatchObject({ text: '고친 답글\n둘째 줄', status: 'pending' })
  })

  it.each(["status='ignored'", 'is_spam=1', "hide_status='HIDDEN'", "text='Edited comment'"])(
    'rejects human input after the comment changes: %s', async (change) => {
      const id = incoming()
      const data = form(id)
      db.prepare(`UPDATE incoming_replies SET ${change} WHERE id=?`).run(id)
      expect(await writeReplyAction(null, data)).toMatchObject({ ok: false })
      expect(replies()).toHaveLength(0)
    })

  it('does not bypass uncertain-publication protection even when human text is unchanged', async () => {
    const id = incoming()
    const saved = await writeReplyAction(null, form(id))
    db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(saved.postId)
    expect(await writeReplyAction(null, form(id))).toMatchObject({ ok: false })
    expect(getPost(saved.postId!)?.publication_uncertain).toBe(1)
  })
  it('skips remotely hidden replies before applying the draft limit', async () => {
    const visible = incoming()
    const root = getReply(visible)!.root_post_id
    for (let i = 0; i < 5; i++) {
      db.prepare(`INSERT INTO incoming_replies
        (threads_reply_id, root_post_id, text, hide_status, timestamp)
        VALUES (?, ?, 'Hidden reply', 'HIDDEN', '2000-01-01T00:00:00Z')`).run(`hidden-${i}`, root)
    }
    expect(await draftPendingReplies(5)).toEqual([expect.objectContaining({ ok: true })])
    expect(generate).toHaveBeenCalledTimes(1)
    expect(getReply(visible)?.status).toBe('drafted')
  })
  it.each([true, false])('manual action stays pending with auto_publish=%s', async (auto) => {
    setSetting('auto_publish', auto)
    const id = incoming()
    expect(await draftNow(id)).toMatchObject({ ok: true })
    await settleBackgroundWork()
    const alias = await import('@/lib/services/reply-monitor')
    expect(alias.draftRequestedReply).toHaveBeenCalledExactlyOnceWith(id)
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({
      status: 'pending', generated_by: 'ai', reply_to_threads_id: 'synthetic-reply',
    })
    expect(getReply(id)).toMatchObject({ status: 'drafted', replied_post_id: replies()[0].id })
  })

  it.each([true, false])('automatic drafts wait for approval regardless of the post auto_publish=%s', async (auto) => {
    setSetting('auto_publish', auto)
    incoming()
    expect(await draftPendingReplies()).toEqual([expect.objectContaining({ ok: true })])
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({ status: 'pending', generated_by: 'ai', publish_requested_at: null })
  })

  it('reply auto-publish approves a clean automatic draft and leaves queueing to the publish job', async () => {
    incoming()
    expect(await draftPendingReplies(5, { autoPublish: true })).toEqual([expect.objectContaining({ ok: true })])
    expect(replies()[0]).toMatchObject({ status: 'approved', generated_by: 'ai', publish_requested_at: null })
  })

  // 2026-12-13 사용자: 승인은 안 한다 — 검토 사유가 붙으면 알아서 다시 쓴다
  it('reply auto-publish rewrites a flagged draft with the reason and approves the clean rewrite', async () => {
    incoming()
    generate.mockResolvedValueOnce({ ...generated, text: 'Flagged text', reviewReason: 'Synthetic review' })
    expect(await draftPendingReplies(5, { autoPublish: true })).toEqual([expect.objectContaining({ ok: true })])
    expect(generate).toHaveBeenCalledTimes(2)
    expect(generate.mock.calls[1][0]).toMatchObject({ rewrite: { text: 'Flagged text', reason: 'Synthetic review' } })
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({ status: 'approved', text: generated.text, error: null })
  })

  it('reply auto-publish skips the comment when every rewrite is still flagged, instead of queueing it', async () => {
    const id = incoming()
    generate.mockResolvedValue({ ...generated, reviewReason: 'Synthetic review' })
    const [result] = await draftPendingReplies(5, { autoPublish: true })
    expect(result).toMatchObject({ ok: false, skipped: true })
    expect(generate).toHaveBeenCalledTimes(3)
    expect(replies()).toHaveLength(0)
    expect(getReply(id)).toMatchObject({ status: 'ignored', skip_reason: expect.stringContaining('Synthetic review') })
  })

  it('drafts without auto-publish keep the review warning for a person', async () => {
    incoming()
    generate.mockResolvedValueOnce({ ...generated, reviewReason: 'Synthetic review' })
    expect(await draftPendingReplies(5)).toEqual([expect.objectContaining({ ok: true })])
    expect(generate).toHaveBeenCalledTimes(1)
    expect(replies()[0]).toMatchObject({ status: 'pending', error: '검토 필요: Synthetic review' })
  })

  it('a requested (manual) draft is never auto-published', async () => {
    const id = incoming()
    expect(await draftReplyFor(id, { forceStatus: 'pending', autoPublish: true })).toMatchObject({ ok: true })
    expect(replies()[0]).toMatchObject({ status: 'pending', publish_requested_at: null })
  })

  it('inserts mock provenance and pending status together, without a post-hoc update', async () => {
    setSetting('auto_publish', true)
    const id = incoming()
    generate.mockResolvedValueOnce({ ...generated, mocked: true })
    db.exec(`CREATE TRIGGER require_mock_pending BEFORE INSERT ON posts
      WHEN NEW.type='reply' AND (NEW.status <> 'pending' OR NEW.generated_by IS NOT 'mock')
      BEGIN SELECT RAISE(ABORT, 'unsafe mock insertion'); END;
      CREATE TRIGGER forbid_reply_update BEFORE UPDATE ON posts
      WHEN OLD.type='reply'
      BEGIN SELECT RAISE(ABORT, 'post-hoc reply update'); END;`)
    expect(await draftReplyFor(id)).toMatchObject({ ok: true, mocked: true })
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({ status: 'pending', generated_by: 'mock' })
  })

  it.each(['manual', 'automatic'])('overlapping generation creates one draft when %s finishes first', async (first) => {
    setSetting('auto_publish', true)
    const id = incoming()
    const finishManual = deferredGeneration()
    const manual = draftReplyFor(id, { forceStatus: 'pending' })
    const finishAutomatic = deferredGeneration()
    const automatic = draftPendingReplies()
    expect(generate).toHaveBeenCalledTimes(2)

    if (first === 'manual') {
      finishManual()
      expect(await manual).toMatchObject({ ok: true })
      finishAutomatic()
      expect(await automatic).toEqual([expect.objectContaining({ ok: false })])
    } else {
      finishAutomatic()
      expect(await automatic).toEqual([expect.objectContaining({ ok: true })])
      finishManual()
      expect(await manual).toMatchObject({ ok: false })
    }
    expect(replies()).toHaveLength(1)
    expect(replies()[0].status).toBe('pending')
    expect(getReply(id)?.replied_post_id).toBe(replies()[0].id)
  })

  it('never upgrades a preexisting manual draft, even after incoming status resets', async () => {
    setSetting('auto_publish', true)
    const id = incoming()
    expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: true })
    db.prepare("UPDATE incoming_replies SET status='new' WHERE id=?").run(id)
    expect(await draftPendingReplies()).toEqual([])
    expect(generate).toHaveBeenCalledTimes(1)
    expect(replies()).toHaveLength(1)
    expect(replies()[0].status).toBe('pending')
  })

  it.each([
    "status='ignored'", "status='responded'", 'is_spam=1',
    "hidden_at='2026-01-15T12:00:00Z'", "hide_status='HIDDEN'",
    "hide_status='COVERED'", "hide_status='BLOCKED'", "hide_status='RESTRICTED'",
    'is_reply_owned_by_me=1', "text='Changed question'", 'root_post_id=NULL',
    "threads_reply_id='changed-target'", "parent_reply_id='changed-parent'",
    "author_username='changed-author'",
  ])('refuses changed incoming state during generation: %s', async (change) => {
    const id = incoming()
    const finish = deferredGeneration()
    const pending = draftReplyFor(id, { forceStatus: 'pending' })
    db.prepare(`UPDATE incoming_replies SET ${change} WHERE id=?`).run(id)
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(replies()).toEqual([])
    expect(getReply(id)?.replied_post_id).toBeNull()
  })

  it('refuses a reply deleted during generation', async () => {
    const id = incoming()
    const finish = deferredGeneration()
    const pending = draftReplyFor(id)
    db.prepare('DELETE FROM incoming_replies WHERE id=?').run(id)
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(replies()).toEqual([])
  })

  it('refuses changed root context during generation', async () => {
    const id = incoming()
    const finish = deferredGeneration()
    const pending = draftReplyFor(id)
    db.prepare("UPDATE posts SET text='Changed root' WHERE id=?").run(getReply(id)!.root_post_id)
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(replies()).toEqual([])
  })

  // Only comments directly on my post or self-thread get a reply, so the ancestor is my own self-thread.
  it.each(['text', 'ownership', 'parent', 'deleted', 'local-text'])('discards changed self-thread history during generation: %s', async (change) => {
    const id = incoming()
    const rootId = getReply(id)!.root_post_id
    db.prepare("UPDATE incoming_replies SET parent_reply_id='ancestor' WHERE id=?").run(id)
    if (change === 'local-text') {
      db.prepare(`INSERT INTO posts(type,text,status,threads_media_id,reply_to_threads_id)
        VALUES ('self_thread','Earlier thread','published','ancestor','synthetic-root')`).run()
    } else {
      db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,is_reply_owned_by_me)
        VALUES ('ancestor',?,'synthetic-root','Earlier thread',1)`).run(rootId)
    }
    const finish = deferredGeneration()
    const pending = draftReplyFor(id)
    expect(generate.mock.calls[0][0].history).toEqual([{ from: 'me', text: 'Earlier thread' }])
    if (change === 'text') db.prepare("UPDATE incoming_replies SET text='Changed ancestor' WHERE threads_reply_id='ancestor'").run()
    if (change === 'ownership') db.prepare("UPDATE incoming_replies SET is_reply_owned_by_me=0 WHERE threads_reply_id='ancestor'").run()
    if (change === 'parent') {
      db.prepare("INSERT INTO incoming_replies(threads_reply_id,root_post_id,text) VALUES ('older',?,'Older context')").run(rootId)
      db.prepare("UPDATE incoming_replies SET parent_reply_id='older' WHERE threads_reply_id='ancestor'").run()
    }
    if (change === 'deleted') db.prepare("DELETE FROM incoming_replies WHERE threads_reply_id='ancestor'").run()
    if (change === 'local-text') db.prepare("UPDATE posts SET text='Changed local answer' WHERE threads_media_id='ancestor'").run()
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(replies().filter((post) => post.status !== 'published')).toEqual([])
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['another comment', "INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text) VALUES ('ancestor',?,'synthetic-root','Earlier question')"],
    ['our reply', "INSERT INTO posts(type,text,status,threads_media_id,reply_to_threads_id,parent_post_id) VALUES ('reply','Earlier answer','published','ancestor','other',?)"],
    ['an unknown parent', null],
  ])('refuses a follow-up under %s without calling the model', async (_label, sql) => {
    const id = incoming()
    db.prepare("UPDATE incoming_replies SET parent_reply_id='ancestor' WHERE id=?").run(id)
    if (sql) db.prepare(sql).run(getReply(id)!.root_post_id)
    expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: false, error: expect.stringContaining('대댓글') })
    expect(generate).not.toHaveBeenCalled()
    expect(replies().filter((post) => post.status !== 'published')).toEqual([])
    const reply = getReply(id)!
    const data = new FormData()
    for (const [key, value] of Object.entries({ reply_id: String(id), text: 'Human reply', reply_text: reply.text ?? '', draft_id: '', revision: '' })) data.set(key, value)
    expect(await writeReplyAction(null, data)).toMatchObject({ ok: false, message: expect.stringContaining('대댓글') })
  })

  it('passes the captured persona and discards a result after persona changes', async () => {
    const id = incoming()
    db.prepare("INSERT INTO personas(name,bio) VALUES ('Original persona','Original facts')").run()
    const persona = getPersona()
    const finish = deferredGeneration()
    const pending = draftReplyFor(id)
    expect(generate.mock.calls[0][0]).toMatchObject({ persona })
    db.prepare("UPDATE personas SET bio='Changed facts'").run()
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(replies()).toEqual([])
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('rechecks an existing rejected draft that was approved during generation', async () => {
    const id = incoming()
    const previous = await draftReplyFor(id, { forceStatus: 'pending' })
    if (!previous.ok) throw new Error(previous.error)
    db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(previous.postId)
    const finish = deferredGeneration()
    const pending = draftReplyFor(id)
    db.prepare("UPDATE posts SET status='approved' WHERE id=?").run(previous.postId)
    finish()
    expect(await pending).toMatchObject({ ok: false })
    expect(replies()).toHaveLength(1)
    expect(getPost(previous.postId)?.status).toBe('approved')
  })

  it('rolls back draft creation when incoming linkage fails', async () => {
    const id = incoming()
    db.exec(`CREATE TRIGGER fail_link BEFORE UPDATE OF replied_post_id ON incoming_replies
      BEGIN SELECT RAISE(ABORT, 'synthetic linkage failure'); END;`)
    await expect(draftReplyFor(id)).rejects.toThrow('synthetic linkage failure')
    expect(replies()).toEqual([])
    expect(getReply(id)).toMatchObject({ status: 'new', replied_post_id: null })
  })
})
