import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from './setup'
import { UsedImages } from '../src/app/posts/used-images'

vi.mock('@/lib/clients/media-host', () => ({
  mediaPreviewUrl: (p: string, width?: number, hash?: string) => `mock:${p}?w=${width ?? ''}&h=${hash ?? ''}`,
}))
vi.mock('@/lib/services/media-screener', () => ({ screenFlagLabels: () => [] }))
vi.mock('@/lib/media/post-preview', () => import('../src/lib/media/post-preview'))

function publishedPost(id: number, publishedAt: string, status = 'published') {
  db.prepare(`INSERT INTO posts (id,type,status,text,published_at,permalink) VALUES (?,'post',?,?,?,?)`)
    .run(id, status, `synthetic caption ${id}`, publishedAt, status === 'published' ? `https://threads.example/p/${id}` : null)
  db.prepare(`INSERT INTO post_media (post_id,kind,local_path,generated_path,source_sha256,media_sha256)
    VALUES (?,'image',?,?,'src-hash','final-hash')`).run(id, `/synthetic/media/inbox/${id}.png`, `/synthetic/media/generated/${id}.png`)
}

beforeEach(() => {
  publishedPost(1, '2026-01-10T00:00:00Z')
  publishedPost(2, '2026-01-12T00:00:00Z')
  publishedPost(3, '2026-01-13T00:00:00Z', 'approved')
})

it('shows only media from published posts, newest first, with the published image and links', () => {
  const html = renderToStaticMarkup(<UsedImages page={1} />)
  expect(html).toContain('사진과 영상 2개')
  expect(html).not.toContain('synthetic caption 3')
  expect(html.indexOf('synthetic caption 2')).toBeLessThan(html.indexOf('synthetic caption 1'))
  expect(html).toContain('src="mock:/synthetic/media/generated/2.png?w=')
  expect(html).toContain('href="mock:/synthetic/media/inbox/2.png?w=')
  expect(html).toContain('href="/posts?post=2"')
  expect(html).toContain('href="https://threads.example/p/2"')
  expect(html).not.toMatch(/<button|<form/)
  expect(html).not.toContain('다음')
})

it('pages by post and shows an empty state past the end', () => {
  for (let id = 10; id < 41; id++) publishedPost(id, `2026-01-14T00:${String(id).padStart(2, '0')}:00Z`)
  expect(renderToStaticMarkup(<UsedImages page={1} />)).toContain('href="/posts?view=images&amp;page=2"')
  const last = renderToStaticMarkup(<UsedImages page={2} />)
  expect(last).toContain('synthetic caption 1')
  expect(last).toContain('href="/posts?view=images"')
  expect(renderToStaticMarkup(<UsedImages page={9} />)).toContain('아직 게시에 쓴 사진이 없습니다')
})
