import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { ActionNoticeProvider } from '../src/components/action-notice'
import PostsPage from '../src/app/posts/page'
import MyRepliesPage from '../src/app/my-replies/page'
import { db } from './setup'

vi.mock('next/navigation', async (importOriginal) => ({ ...await importOriginal<typeof import('next/navigation')>(),
  redirect: (to: string) => { throw new Error(`redirect:${to}`) } }))
const { stub } = vi.hoisted(() => ({ stub: (names: string) => Object.fromEntries(names.split(' ').map((n) => [n, vi.fn()])) }))
vi.mock('../src/app/posts/actions', () => stub('createPostAction publishNowAction approveAction rejectAction discardAction deleteAction updatePostAction withdrawApprovalAction recoverPublicationAction createThreadAction'))
vi.mock('../src/app/queue/actions', () => stub('rememberGenerateOptions generatePostAction regenerateAction generateSelfThreadAction suggestTagAction'))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => false }))
vi.mock('@/lib/media/post-preview', () => ({ postMediaViews: () => new Map() }))

function seed() {
  const root = Number(db.prepare(`INSERT INTO posts(type,text,status,threads_media_id) VALUES ('post','Synthetic my post','published','root')`).run().lastInsertRowid)
  const thread = Number(db.prepare(`INSERT INTO posts(type,text,status,parent_post_id) VALUES ('self_thread','Synthetic my thread','published',?)`).run(root).lastInsertRowid)
  db.prepare(`INSERT INTO incoming_replies(threads_reply_id,root_post_id,parent_reply_id,text,author_username) VALUES ('c1',?,'root','Synthetic question','alice')`).run(root)
  const reply = Number(db.prepare(`INSERT INTO posts(type,text,status,reply_to_threads_id,parent_post_id,permalink) VALUES ('reply','Synthetic my answer','published','c1',?,'https://threads.example/a')`).run(root).lastInsertRowid)
  return { root, thread, reply }
}
const html = async (Page: typeof MyRepliesPage, query: Record<string, string> = {}) =>
  renderToStaticMarkup(<ActionNoticeProvider>{await Page({ searchParams: Promise.resolve(query) })}</ActionNoticeProvider>)

it('loads history in bounded pages while preserving access to older replies', async () => {
  const insert = db.prepare("INSERT INTO posts(type,status,text,created_at) VALUES ('reply','published',?,'2026-01-15T12:00:00Z')")
  for (let i = 1; i <= 61; i++) insert.run(`history-reply-${i}-end`)
  const first = await html(MyRepliesPage)
  expect(first).toContain('history-reply-61-end')
  expect(first).not.toContain('history-reply-1-end')
  expect(first).toContain('href="/my-replies?page=2"')
  const second = await html(MyRepliesPage, { page: '2' })
  expect(second).toContain('history-reply-1-end')
  expect(second).not.toContain('history-reply-61-end')
  expect(second).not.toContain('>다음</a>')
})

it('shows only my posts and self-threads under 메시지', async () => {
  seed()
  const page = await html(PostsPage)
  expect(page).toContain('메시지')
  expect(page).toContain('Synthetic my post')
  expect(page).toContain('Synthetic my thread')
  expect(page).not.toContain('Synthetic my answer')
})

it('shows my replies under 댓글 with the comment each one answers', async () => {
  seed()
  const page = await html(MyRepliesPage)
  expect(page).toContain('Synthetic my answer')
  expect(page).toContain('@alice의 댓글: Synthetic question')
  expect(page).toContain('href="/replies?reply=1#reply-1"')
  expect(page).not.toContain('Synthetic my post')
  // 직접 작성 폼은 메시지에만 있다
  expect(page).not.toContain('작성하고 게시')
})

it('sends a record link to the menu that owns it', async () => {
  const ids = seed()
  await expect(html(PostsPage, { post: String(ids.reply) })).rejects.toThrow(`redirect:/my-replies?post=${ids.reply}#post-${ids.reply}`)
  await expect(html(MyRepliesPage, { post: String(ids.thread) })).rejects.toThrow(`redirect:/posts?post=${ids.thread}#post-${ids.thread}`)
})

it('lists published posts by when they actually went out, newest first', async () => {
  const insert = (text: string, created: string, published: string | null, scheduled: string | null = null) =>
    db.prepare(`INSERT INTO posts(type,text,status,created_at,published_at,scheduled_at) VALUES ('post',?,?,?,?,?)`)
      .run(text, published ? 'published' : 'pending', created, published, scheduled)
  insert('Old draft published today', '2026-08-11T06:23:06Z', '2026-10-05T12:35:49Z')
  insert('Recent draft published earlier', '2026-10-02T18:38:46Z', '2026-10-03T01:39:56Z')
  insert('Published long ago', '2026-08-10T06:25:16Z', '2026-08-10T06:45:11+0000')
  insert('Waiting for tomorrow', '2026-10-04T00:00:00Z', null, '2026-10-06T01:00:00Z')
  const page = await html(PostsPage)
  const order = ['Waiting for tomorrow', 'Old draft published today', 'Recent draft published earlier', 'Published long ago'].map((t) => page.indexOf(t))
  expect(order.every((at) => at >= 0)).toBe(true)
  expect([...order].sort((x, y) => x - y)).toEqual(order)
})
