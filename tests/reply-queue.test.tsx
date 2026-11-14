import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { getPendingCount, getQueueCount, listPosts, listQueuePosts } from '@/lib/services/queue'
import { queueHref } from '@/lib/status'
import { replyQueueContext } from '@/lib/services/comment-threads'
import { ActionNoticeProvider } from '../src/components/action-notice'
import QueuePage from '../src/app/queue/page'
import ReplyQueuePage from '../src/app/reply-queue/page'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ redirect: vi.fn((to: string) => { throw new Error(`redirect:${to}`) }) }))
vi.mock('next/navigation', async (importOriginal) => ({ ...await importOriginal<typeof import('next/navigation')>(), redirect: mocks.redirect }))
vi.mock('../src/app/posts/actions', () => ({ approveAction: vi.fn(), publishNowAction: vi.fn(), rejectAction: vi.fn(), updatePostAction: vi.fn() }))
vi.mock('../src/app/queue/actions', () => ({ regenerateAction: vi.fn(), generatePostAction: vi.fn(), generateSelfThreadAction: vi.fn(), suggestTagAction: vi.fn() }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => false }))
vi.mock('@/lib/media/categories', () => import('../src/lib/media/categories'))
vi.mock('../src/app/replies/actions', () => ({ regenerateReplyAction: vi.fn() }))
vi.mock('@/lib/media/post-preview', () => ({ postMediaViews: () => new Map() }))
vi.mock('@/lib/services/media-manager', () => ({ listUsableAssets: () => [] }))

function seed() {
  const root = Number(db.prepare(`INSERT INTO posts(type,text,status,threads_media_id) VALUES ('post','Synthetic root text','published','root')`).run().lastInsertRowid)
  const post = Number(db.prepare(`INSERT INTO posts(type,text,status) VALUES ('post','Synthetic pending post','pending')`).run().lastInsertRowid)
  const thread = Number(db.prepare(`INSERT INTO posts(type,text,status,parent_post_id) VALUES ('self_thread','Synthetic thread','draft',?)`).run(root).lastInsertRowid)
  db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,author_username) VALUES ('c1',?,'root','Synthetic question','alice')`).run(root)
  const reply = Number(db.prepare(`INSERT INTO posts(type,text,status,reply_to_threads_id,parent_post_id) VALUES ('reply','Synthetic answer','pending','c1',?)`).run(root).lastInsertRowid)
  return { root, post, thread, reply }
}

const page = async (Page: typeof QueuePage, query: Record<string, string> = {}) =>
  renderToStaticMarkup(<ActionNoticeProvider>{await Page({ searchParams: Promise.resolve(query) })}</ActionNoticeProvider>)

it('splits pending work into a post queue and a reply queue', () => {
  const ids = seed()
  expect([getPendingCount(), getPendingCount('post'), getPendingCount('reply')]).toEqual([2, 1, 1])
  expect(listPosts({ status: ['pending', 'draft'], queue: 'post' }).map(p => p.id).sort()).toEqual([ids.post, ids.thread].sort())
  expect(listPosts({ status: ['pending', 'draft'], queue: 'reply' }).map(p => p.id)).toEqual([ids.reply])
  expect(queueHref({ id: 5, type: 'reply' })).toBe('/reply-queue?post=5#post-5')
  expect(queueHref({ id: 5, type: 'self_thread' })).toBe('/queue?post=5#post-5')
  expect(replyQueueContext([{ id: ids.reply, reply_to_threads_id: 'c1' }]).get(ids.reply))
    .toMatchObject({ author: 'alice', text: 'Synthetic question', rootPostId: ids.root, rootText: 'Synthetic root text', goneAt: null })
})

it('shows only posts and self-threads on the post queue', async () => {
  seed()
  const html = await page(QueuePage)
  expect(html).toContain('메시지 승인 큐')
  expect(html).toContain('Synthetic pending post')
  expect(html).toContain('Synthetic thread')
  expect(html).not.toContain('Synthetic answer')
})

it('shows each reply with the comment it answers and my post', async () => {
  const ids = seed()
  const html = await page(ReplyQueuePage)
  expect(html).toContain('답글 승인 큐')
  expect(html).toContain('Synthetic answer')
  expect(html).toContain('Synthetic question')
  expect(html).toContain('@alice')
  expect(html).toContain('Synthetic root text')
  expect(html).toContain(`href="/replies?reply=1#reply-1"`)
  expect(html).toContain(`id="post-${ids.reply}"`)
  expect(html).not.toContain('Synthetic pending post')
  // 답글은 말투 없이 같은 댓글에 다시 만든다
  expect(html).not.toContain('다시 생성할 때 쓸 말투')
  const regenerate = html.match(/<button[^>]*title="같은 댓글에 답글 초안을 새로 만듭니다[^>]*>/)?.[0]
  expect(regenerate).toBeDefined()
  expect(regenerate).not.toContain('disabled=""')
  expect(html).toContain('응답 안 함')
  db.prepare("UPDATE incoming_replies SET gone_at='2026-01-01T00:00:00Z'").run()
  expect(await page(ReplyQueuePage)).toContain('Threads에서 지워진 댓글입니다')
})

it('sends old links to the queue that owns the post', async () => {
  const ids = seed()
  await expect(page(QueuePage, { post: String(ids.reply) })).rejects.toThrow(`redirect:/reply-queue?post=${ids.reply}#post-${ids.reply}`)
  await expect(page(ReplyQueuePage, { post: String(ids.thread) })).rejects.toThrow(`redirect:/queue?post=${ids.thread}#post-${ids.thread}`)
  expect(await page(ReplyQueuePage, { post: String(ids.reply) })).toContain('선택한 답글을 확인하고 있습니다.')
})

it('retains three old topics when ten new topics arrive, shows all styles and counts topics in the sidebar', async () => {
  db.prepare("INSERT INTO candidate_batches(id,requested,made,finished_at) VALUES (1,3,3,'2026-01-14T12:00:00Z'),(2,10,10,'2026-01-15T12:00:00Z')").run()
  const insert = db.prepare("INSERT INTO posts(id,type,status,text,topic_group,candidate_batch,created_at) VALUES (?,'post','pending',?,?,?,?)")
  for (let topic = 0; topic < 13; topic++) {
    const lead = topic * 5 + 1
    for (let style = 0; style < 5; style++) {
      insert.run(lead + style, `stored-topic-${topic}-style-${style}`, lead, topic < 3 ? 1 : 2,
        topic < 3 ? '2026-01-14T12:00:00Z' : '2026-01-15T12:00:00Z')
    }
  }
  expect(getPendingCount('post')).toBe(65)
  expect(getQueueCount('post')).toBe(13)
  expect(listQueuePosts('post')).toHaveLength(65)
  const html = await page(QueuePage)
  for (let topic = 0; topic < 13; topic++) {
    for (let style = 0; style < 5; style++) expect(html).toContain(`stored-topic-${topic}-style-${style}`)
  }
  expect(html).toContain('주제 13개')
  expect(html).toContain('글 65개')
  expect(html).not.toMatch(/>주제 \d+<\/span>/)
})

it('counts standalone drafts and queued publications with the same membership as the displayed queue', () => {
  db.prepare("INSERT INTO posts(type,status,publish_requested_at) VALUES ('post','draft',NULL),('post','approved',NULL),('post','approved','2026-01-15T12:00:00Z'),('reply','pending',NULL),('post','published',NULL)").run()
  expect(listQueuePosts('post')).toHaveLength(2)
  expect(getQueueCount('post')).toBe(2)
  expect(getQueueCount('reply')).toBe(1)
})

it('shows a retained failed topic as a failed draft with regeneration instead of an empty style or scheduled slot', async () => {
  db.prepare("INSERT INTO candidate_batches(id,requested,failed,finished_at) VALUES (1,1,1,'2026-01-15T12:00:00Z')").run()
  db.prepare(`INSERT INTO posts(type,status,text,error,candidate_batch)
    VALUES ('post','pending','','Claude invalid_output: review_reason maximum 200',1)`).run()
  const html = await page(QueuePage)
  expect(html).toContain('본문 생성 실패')
  expect(html).toContain('본문 생성에 실패한 초안입니다')
  expect(html).not.toContain('아직 본문이 생성되지 않은 예약 슬롯입니다')
  expect(html).not.toContain('>스타일</p>')
  expect(html).toContain('이전 생성 실패 기록')
  const generate = html.match(/<button[^>]*title="AI로 본문을 생성합니다[^>]*>/)?.[0]
  expect(generate).toBeDefined()
  expect(generate).not.toContain('disabled=""')
})
