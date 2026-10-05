import Link from 'next/link'
import { redirect } from 'next/navigation'
import { MessageSquareReply } from 'lucide-react'
import { Alert, Card, EmptyState, LinkButton, PageHeader } from '@/components/ui'
import { replyQueueContext, type ReplyQueueContext } from '@/lib/services/comment-threads'
import { getPost, listPosts } from '@/lib/services/queue'
import { formatSeoul } from '@/lib/time'
import { backgroundStatus } from '@/lib/services/background-work'
import { hasToken } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { inQueue, queueHref, queueKindOf, recordHref } from '@/lib/status'
import { hasCommentMedia } from '@/lib/comment-media'
import { QueueCard } from '../queue/queue-card'
import { CommentMedia } from '../replies/comment-media'

export const dynamic = 'force-dynamic'

/** 어느 댓글에 다는 답인지 — 답글만 보면 무슨 말에 대한 답인지 알 수 없다. */
function CommentContext({ c }: { c: ReplyQueueContext | undefined }) {
  if (!c) return <p className="mb-2 text-xs text-muted-foreground">답할 댓글 기록을 찾지 못했습니다.</p>
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      {c.rootText ? (
        <p className="thread-mine line-clamp-2 break-words rounded-[var(--radius-sm)] py-1 pl-2 text-xs text-muted-foreground">
          <span className="font-semibold text-[var(--thread-mine)]">내 글{c.rootPostId ? ` #${c.rootPostId}` : ''}</span> · {c.rootText}
        </p>
      ) : null}
      <div className="thread-l1 rounded-[var(--radius-sm)] py-1 pl-2">
        <p className="mb-0.5 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-mono">{c.author ? `@${c.author}` : '비공개 사용자'}</span>
          <span className="text-muted-foreground">님의 댓글</span>
          <Link href={`/replies?reply=${c.replyId}#reply-${c.replyId}`} className="text-primary underline">댓글 #{c.replyId}</Link>
        </p>
        {c.text?.trim() ? <p className="text-[15px] whitespace-pre-wrap break-words">{c.text}</p>
          : hasCommentMedia(c.mediaType) ? null : <p className="text-[15px] text-muted-foreground">(본문 없음)</p>}
        <CommentMedia mediaType={c.mediaType} mediaUrl={c.mediaUrl} href={c.permalink} />
      </div>
      {c.goneAt ? <Alert tone="warn">Threads에서 지워진 댓글입니다. 이 답글은 게시되지 않습니다 — 거절하세요.</Alert>
        : c.cautionReason ? <Alert tone="warn">주의 댓글({c.cautionReason})입니다. 이 답글은 게시되지 않습니다.</Alert> : null}
    </div>
  )
}

export default async function ReplyQueuePage({ searchParams }: { searchParams: Promise<{ post?: string | string[] }> }) {
  const query = await searchParams
  const postId = typeof query.post === 'string' && /^\d+$/.test(query.post) && Number.isSafeInteger(Number(query.post)) && Number(query.post) > 0 ? Number(query.post) : undefined
  const selected = postId ? getPost(postId) : undefined
  // 게시물·이어쓰기는 메시지 승인 큐에서 본다
  if (selected && queueKindOf(selected.type) === 'post') redirect(queueHref(selected))
  const posts = query.post !== undefined
    ? selected && inQueue(selected) ? [selected] : []
    : listPosts({ status: ['pending', 'draft', 'approved', 'publishing'], limit: 100, queue: 'reply' }).filter(inQueue)
  const context = replyQueueContext(posts)
  const canPublish = hasToken() || isMockMode()
  const work = backgroundStatus()
  const draftsInFlight = work.draftOrder.length + work.drafting.length

  return (
    <>
      <PageHeader
        title="답글 승인 큐"
        description="댓글에 달 답글 초안을 확인하고 승인·수정·거절합니다. 승인 전에는 게시되지 않습니다. 댓글 관리 화면의 '승인하고 게시'와 같은 초안입니다."
        action={<LinkButton href="/replies">댓글 관리</LinkButton>}
      />
      <div className="flex flex-col gap-3">
        {draftsInFlight ? (
          <Alert tone="info" title={`답글 초안 ${draftsInFlight}개를 만드는 중입니다`}>
            서버가 뒤에서 만들고, 다 되면 이 큐에 나타납니다. 그동안 다른 카드는 그대로 승인·수정할 수 있습니다.
          </Alert>
        ) : null}
        {query.post !== undefined ? (
          <Alert tone="info" title={postId ? `답글 #${postId}` : '올바른 게시물 ID가 아닙니다.'}>
            {selected && !inQueue(selected) ? '이 답글은 더 이상 승인 큐에 없습니다. 게시물 기록에서 현재 상태를 확인하세요.' : !selected ? '답글을 찾을 수 없습니다.' : '선택한 답글을 확인하고 있습니다.'}
            <div className="mt-2 flex gap-2">
              {selected ? <LinkButton href={recordHref(selected)}>답글 기록</LinkButton> : null}
              <LinkButton href="/reply-queue">답글 승인 큐</LinkButton>
            </div>
          </Alert>
        ) : null}

        {posts.length === 0 ? (
          <Card>
            <EmptyState
              icon={MessageSquareReply}
              title="승인 대기 중인 답글이 없습니다"
              description="댓글 관리에서 'AI 답글 초안 모두 만들기'나 글별·댓글별 초안 버튼을 누르면 여기에 쌓입니다."
            />
          </Card>
        ) : (
          <ul className="flex flex-col gap-2">
            {posts.map((p) => (
              <li key={p.id} id={`post-${p.id}`}>
                <QueueCard
                  post={p}
                  media={[]}
                  canPublish={canPublish}
                  scheduledLabel={p.scheduled_at ? `예정 ${formatSeoul(p.scheduled_at)}` : '예약 시각 없음'}
                  context={<CommentContext c={context.get(p.id)} />}
                  publishPosition={work.publishOrder.includes(p.id) ? work.publishOrder.indexOf(p.id) : null}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}
