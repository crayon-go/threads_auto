import { beforeEach, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { commentStats, listCommentGroups, replyDraftTargets } from '../src/lib/services/comment-threads'
import { draftReplyFor, fetchNewReplies, getReply, saveManualReply } from '../src/lib/services/reply-monitor'
import { allowedCommentImageUrl } from '../src/lib/media/comment-image'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), conversation: vi.fn(), image: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/clients/threads', async () => ({ ...(await import('./setup')).api,
  getConversation: async (...args: unknown[]) => ({ replies: await mocks.conversation(...args), nextCursor: null }) }))
vi.mock('@/lib/media/comment-image', () => ({ commentImageInput: mocks.image }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

const IMAGE = 'https://scontent-ssn1-1.cdninstagram.com/v/photo.jpg?sig=1'
const THUMB = 'https://scontent-ssn1-1.cdninstagram.com/v/thumb.jpg?sig=1'
const decoded = { base64: 'aGVsbG8=', mediaType: 'image/jpeg' as const }

beforeEach(() => {
  mocks.generate.mockReset().mockResolvedValue({ ok: true, text: 'Synthetic answer', mocked: false })
  mocks.conversation.mockReset().mockResolvedValue([])
  mocks.image.mockReset().mockResolvedValue(decoded)
})

function root() {
  const draft = createDraft({ text: 'Synthetic root' }, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  db.prepare("UPDATE posts SET status='published', threads_media_id='root', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(draft.id)
  return draft.id
}

const reply = (id: string, extra: Record<string, unknown>) =>
  ({ id, replied_to: { id: 'root' }, timestamp: new Date().toISOString(), ...extra })
const idOf = (threadsId: string) =>
  (db.prepare('SELECT id FROM incoming_replies WHERE threads_reply_id=?').get(threadsId) as { id: number }).id

it('keeps the photo a comment came with, and treats a photo-only comment as an ordinary comment', async () => {
  root()
  mocks.conversation.mockResolvedValue([
    reply('photo', { text: '멈춰설거야?', media_type: 'IMAGE', media_url: IMAGE }),
    reply('photo-only', { media_type: 'IMAGE', media_url: IMAGE }),
    reply('video', { text: '이거 봐', media_type: 'VIDEO', media_url: 'https://cdn/video.mp4', thumbnail_url: THUMB }),
    reply('carousel', { media_type: 'CAROUSEL_ALBUM' }),
    reply('blank', { media_type: 'TEXT_POST' }),
  ])
  await fetchNewReplies()
  expect(getReply(idOf('photo'))).toMatchObject({ media_type: 'IMAGE', media_url: IMAGE })
  expect(getReply(idOf('video'))).toMatchObject({ media_type: 'VIDEO', media_url: THUMB })
  expect(getReply(idOf('carousel'))).toMatchObject({ media_type: 'CAROUSEL_ALBUM', media_url: null })
  expect(commentStats().buckets).toMatchObject({ blank: 1, reply: 4 })
  expect(listCommentGroups({ filter: 'blank' }).flatMap(g => g.comments.map(c => c.threads_reply_id))).toEqual(['blank'])
  expect(replyDraftTargets()).toHaveLength(4)

  // 사진 주소는 만료된다 — 다시 볼 때 새 주소로 바꾼다
  const fresh = `${IMAGE}&renewed=1`
  mocks.conversation.mockResolvedValue([reply('photo', { text: '멈춰설거야?', media_type: 'IMAGE', media_url: fresh })])
  await fetchNewReplies()
  expect(getReply(idOf('photo'))?.media_url).toBe(fresh)
})

it('shows the photo to the model when drafting, even with no text', async () => {
  root()
  mocks.conversation.mockResolvedValue([
    reply('photo', { text: '멈춰설거야?', media_type: 'IMAGE', media_url: IMAGE }),
    reply('photo-only', { media_type: 'IMAGE', media_url: IMAGE }),
    reply('plain', { text: '반가워요' }),
  ])
  await fetchNewReplies()
  db.prepare('UPDATE incoming_replies SET spam_score=0').run()
  expect(await draftReplyFor(idOf('photo'), { forceStatus: 'pending' })).toMatchObject({ ok: true })
  expect(mocks.image).toHaveBeenCalledWith(IMAGE)
  expect(mocks.generate.mock.calls[0][0]).toMatchObject({ replyText: '멈춰설거야?', media: { label: '사진', image: decoded } })
  expect(await draftReplyFor(idOf('photo-only'), { forceStatus: 'pending' })).toMatchObject({ ok: true })
  expect(mocks.generate.mock.calls[1][0]).toMatchObject({ replyText: '', media: { label: '사진', image: decoded } })
  await draftReplyFor(idOf('plain'), { forceStatus: 'pending' })
  expect(mocks.generate.mock.calls[2][0].media).toBeUndefined()
  expect(mocks.image).toHaveBeenCalledTimes(2)
})

it('still drafts when the photo cannot be fetched, telling the model it cannot see it', async () => {
  root()
  mocks.conversation.mockResolvedValue([reply('photo', { text: '멈춰설거야?', media_type: 'IMAGE', media_url: IMAGE })])
  await fetchNewReplies()
  mocks.image.mockResolvedValue(null)
  expect(await draftReplyFor(idOf('photo'), { forceStatus: 'pending' })).toMatchObject({ ok: true })
  expect(mocks.generate.mock.calls[0][0].media).toEqual({ label: '사진', image: null })
})

it('lets a person answer a photo-only comment by hand, but not a truly empty one', async () => {
  const rootId = root()
  db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,media_type,spam_score)
    VALUES ('photo-only',?,'root',NULL,'IMAGE',0), ('blank',?,'root',NULL,'TEXT_POST',0)`).run(rootId, rootId)
  expect(saveManualReply(idOf('photo-only'), '사진 좋다', { draftId: null, revision: null, text: '' })).toMatchObject({ ok: true })
  expect(saveManualReply(idOf('blank'), '안녕', { draftId: null, revision: null, text: '' })).toMatchObject({ ok: false })
})

it('only fetches comment photos from the Threads CDN over https', () => {
  expect(allowedCommentImageUrl(IMAGE)?.hostname).toBe('scontent-ssn1-1.cdninstagram.com')
  expect(allowedCommentImageUrl('https://video.xx.fbcdn.net/v/a.jpg')).not.toBeNull()
  for (const bad of ['http://scontent.cdninstagram.com/a.jpg', 'https://evil.example/a.jpg', 'https://cdninstagram.com.evil.example/a.jpg',
    'file:///etc/passwd', 'not a url', null]) {
    expect(allowedCommentImageUrl(bad), String(bad)).toBeNull()
  }
})

it('tells the reply writer when the root post is a coupang post (2026-11-25)', async () => {
  const rootId = root()
  db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(rootId)
  mocks.conversation.mockResolvedValue([reply('plain', { text: '장갑 터치 잘 돼요?' })])
  await fetchNewReplies()
  db.prepare('UPDATE incoming_replies SET spam_score=0').run()
  expect(await draftReplyFor(idOf('plain'), { forceStatus: 'pending' })).toMatchObject({ ok: true })
  expect(mocks.generate.mock.calls[0][0]).toMatchObject({ rootKind: 'coupang' })
})
