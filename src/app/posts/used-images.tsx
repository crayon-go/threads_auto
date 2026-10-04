import { ExternalLink, ImageOff } from 'lucide-react'
import Link from 'next/link'
import { Card, EmptyState, LinkButton, PageHeader } from '@/components/ui'
import { getDb } from '@/lib/db'
import { postMediaViews } from '@/lib/media/post-preview'
import { formatSeoul } from '@/lib/time'

const PAGE_SIZE = 30

type PublishedRow = { id: number; text: string; published_at: string | null; permalink: string | null }

/** 게시된 글에 실제로 올라간 사진·영상. 게시 기록이라 여기서는 지우거나 바꾸지 않는다. */
export function UsedImages({ page }: { page: number }) {
  const db = getDb()
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM post_media m JOIN posts p ON p.id=m.post_id
    WHERE p.status='published'`).get() as { n: number }).n
  const posts = db.prepare(`SELECT p.id, p.text, p.published_at, p.permalink FROM posts p
    WHERE p.status='published' AND EXISTS (SELECT 1 FROM post_media m WHERE m.post_id=p.id)
    ORDER BY COALESCE(p.published_at, p.updated_at) DESC, p.id DESC LIMIT ? OFFSET ?`)
    .all(PAGE_SIZE + 1, (page - 1) * PAGE_SIZE) as PublishedRow[]
  const shown = posts.slice(0, PAGE_SIZE)
  const media = postMediaViews(shown.map((p) => p.id))
  const tiles = shown.flatMap((post) => (media.get(post.id) ?? []).map((item) => ({ post, item })))

  return (
    <>
      <PageHeader title="사용한 이미지" description={`게시된 글에 올라간 사진과 영상 ${total}개. 게시 기록이라 삭제하거나 다시 쓰지 않습니다.`} />
      <div className="mb-3 flex gap-2">
        <LinkButton href="/posts">게시물 목록</LinkButton>
        {page > 1 ? <LinkButton href={page === 2 ? '/posts?view=images' : `/posts?view=images&page=${page - 1}`}>이전</LinkButton> : null}
      </div>
      {tiles.length === 0 ? (
        <Card><EmptyState icon={ImageOff} title="아직 게시에 쓴 사진이 없습니다" description="사진이 붙은 글이 게시되면 여기에 모입니다." /></Card>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {tiles.map(({ post, item }) => (
            <li key={item.id}><Card>
              <div className="flex aspect-square items-center justify-center overflow-hidden rounded-[var(--radius-md)] bg-muted">
                {item.kind === 'video' && item.fullUrl ? (
                  <video src={item.fullUrl} controls preload="metadata" className="h-full w-full object-contain" />
                ) : item.thumbUrl ? (
                  <a href={item.fullUrl ?? item.thumbUrl} target="_blank" rel="noreferrer" className="h-full w-full" aria-label={`${item.filename} 크게 보기`}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- signed local preview */}
                    <img src={item.thumbUrl} alt={item.altText ?? item.filename} className="h-full w-full object-contain" />
                  </a>
                ) : <span className="text-sm text-muted-foreground">미리보기 없음</span>}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">{formatSeoul(post.published_at)} 게시</p>
              <p className="mt-1 line-clamp-2 text-sm" title={post.text}>{post.text}</p>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                <Link href={`/posts?post=${post.id}`} className="text-primary underline">게시물 #{post.id}</Link>
                {item.originalUrl ? <a href={item.originalUrl} target="_blank" rel="noreferrer" className="text-primary underline">원본 보기</a> : null}
                {post.permalink ? (
                  <a href={post.permalink} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-primary underline">
                    Threads<ExternalLink size={12} aria-hidden />
                  </a>
                ) : null}
              </div>
            </Card></li>
          ))}
        </ul>
      )}
      {posts.length > PAGE_SIZE ? <div className="mt-3"><LinkButton href={`/posts?view=images&page=${page + 1}`}>다음</LinkButton></div> : null}
    </>
  )
}
