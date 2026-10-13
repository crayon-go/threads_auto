import { ExternalLink, FileText, MessageSquareText } from 'lucide-react'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Card, EmptyState, PageHeader, StatusBadge, Table, Td, Th } from '@/components/ui'
import { MediaStrip } from '@/components/media-strip'
import { postMediaViews } from '@/lib/media/post-preview'
import { getPost, listPosts } from '@/lib/services/queue'
import { MEDIA_TYPE_LABEL, POST_TYPE_LABEL, STATUS_META, queueHref, queueKindOf, recordHref, type PostStatus, type QueueKind } from '@/lib/status'
import { replyQueueContext } from '@/lib/services/comment-threads'
import { formatSeoul } from '@/lib/time'
import { hasToken } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { ComposeForm } from './compose-form'
import { PostRow } from './row-actions'

/** 이어쓰기 폼이 펼쳐질 때 colSpan 으로 쓸 열 개수 — 헤더와 함께 고쳐야 한다 */
const COLUMN_COUNT = 7

/**
 * 좁은 화면에서 숨기는 열. 375px 에서 7열은 표가 잘려서 가로 스크롤 없이는 못 읽는다.
 * 숨긴 정보(예정·게시·종류·미디어·링크)는 내용 칸 아래 한 줄로 대신 보여준다.
 *
 * 기준을 md(768) 가 아니라 xl(1280) 로 잡은 이유: md 에서 사이드바가 나타나 240px 을
 * 가져가므로, 같은 지점에서 7열을 펼치면 본문에 남는 폭이 오히려 더 좁아진다.
 * 1024 에서도 본문은 784px 뿐이라 7열이 세로로 쪼개진다.
 */
const NARROW_HIDE = 'hidden whitespace-nowrap xl:table-cell'

/** 메뉴 둘이 같은 표를 쓴다 — '메시지' 는 내가 올리는 글(게시물·이어쓰기), '내 답글' 은 댓글에 단 내 답글. */
const VIEWS: Record<QueueKind, { path: string; title: string; description: string; empty: string }> = {
  post: {
    path: '/posts',
    title: '메시지',
    description: '내가 올리는 글과 이어쓰기의 생성·게시 이력과 성과를 확인합니다. 댓글에 단 답글은 내 답글 메뉴에 있습니다.',
    empty: '위에서 직접 작성하거나, 스케줄러가 생성한 글이 게시되면 여기에 이력이 남습니다.',
  },
  reply: {
    path: '/my-replies',
    title: '내 답글',
    description: '댓글에 단 내 답글의 게시 현황입니다. 어느 댓글에 단 답인지 함께 보여 줍니다.',
    empty: '댓글 관리에서 답글을 승인하고 게시하면 여기에 이력이 남습니다.',
  },
}

export async function PostHistory({ kind, query }: { kind: QueueKind; query: { post?: string | string[]; status?: string | string[]; page?: string | string[] } }) {
  const view = VIEWS[kind]
  const postId = typeof query.post === 'string' && /^\d+$/.test(query.post) && Number.isSafeInteger(Number(query.post)) && Number(query.post) > 0 ? Number(query.post) : undefined
  const status = typeof query.status === 'string' && Object.hasOwn(STATUS_META, query.status) ? query.status as PostStatus : undefined
  const selected = postId ? getPost(postId) : undefined
  // 다른 메뉴의 글이면 그 메뉴로 보낸다 — 예전 링크(/posts?post=답글)도 맞는 곳으로 간다
  if (selected && queueKindOf(selected.type) !== kind) redirect(recordHref(selected))
  const page = typeof query.page === 'string' && /^\d{1,6}$/.test(query.page) ? Math.max(1, Number(query.page)) : 1
  const rows = query.status !== undefined && !status ? [] : query.post !== undefined
    ? selected && (!status || selected.status === status) ? [selected] : []
    : listPosts({ limit: 51, offset: (page - 1) * 50, status: status ? [status] : undefined, queue: kind, order: 'activity' })
  const posts = rows.slice(0, 50)
  const pageHref = (n: number) => {
    const params = new URLSearchParams()
    if (status) params.set('status', status)
    if (n > 1) params.set('page', String(n))
    return `${view.path}${params.size ? `?${params}` : ''}`
  }
  const media = postMediaViews(posts.map((p) => p.id))
  const canPublish = hasToken() || isMockMode()
  const claudeReady = isClaudeConfigured()
  const comments = kind === 'reply' ? replyQueueContext(posts) : null

  return (
    <>
      <PageHeader
        title={view.title}
        description={isMockMode() ? '모의 모드입니다 — 실제로 Threads에 올라가지 않습니다.' : view.description}
      />

      <div className="flex flex-col gap-3">
        {kind === 'post' ? <ComposeForm canPublish={canPublish} claudeReady={claudeReady} /> : null}
        <nav aria-label={`${view.title} 상태 필터`} className="flex flex-wrap gap-2 text-xs">
          <Link href={view.path} className="text-primary underline" aria-current={!status && query.post === undefined ? 'page' : undefined}>전체</Link>
          {(Object.keys(STATUS_META) as PostStatus[]).map((value) => (
            <Link key={value} href={`${view.path}?status=${value}`} className="text-primary underline" aria-current={status === value ? 'page' : undefined}>{STATUS_META[value].label}</Link>
          ))}
          {kind === 'post'
            ? <Link href="/queue" className="text-primary underline">메시지 승인 큐</Link>
            : <><Link href="/reply-queue" className="text-primary underline">답글 승인 큐</Link><Link href="/replies" className="text-primary underline">댓글 관리</Link></>}
        </nav>
        {query.post !== undefined ? <p className="text-xs text-muted-foreground">{postId ? `#${postId} 조회` : '올바른 ID가 아닙니다.'}</p> : null}
        {query.post === undefined && (posts.length > 0 || page > 1) ? (
          <nav aria-label="기록 페이지" className="flex items-center gap-3 text-sm">
            <span className="text-muted-foreground">{page}쪽 · 한 쪽에 최대 50개</span>
            {page > 1 ? <Link href={pageHref(page - 1)} className="text-primary underline">이전</Link> : null}
            {rows.length > 50 ? <Link href={pageHref(page + 1)} className="text-primary underline">다음</Link> : null}
          </nav>
        ) : null}

        {posts.length === 0 ? (
          <Card>
            <EmptyState
              icon={kind === 'post' ? FileText : MessageSquareText}
              title={query.post !== undefined || query.status !== undefined ? '조건에 맞는 항목이 없습니다' : kind === 'post' ? '아직 올린 글이 없습니다' : '아직 단 답글이 없습니다'}
              description={query.post !== undefined || query.status !== undefined ? '삭제되었거나 조회 조건에 맞지 않습니다. 전체 목록에서 확인하세요.' : view.empty}
            />
          </Card>
        ) : (
          <Card className="p-0">
            <Table>
              <thead>
                <tr>
                  <Th>상태</Th>
                  <Th className={NARROW_HIDE}>종류</Th>
                  <Th>내용</Th>
                  <Th className={NARROW_HIDE}>미디어</Th>
                  <Th className={NARROW_HIDE}>예정·게시</Th>
                  <Th className={NARROW_HIDE}>링크</Th>
                  <Th align="right">동작</Th>
                </tr>
              </thead>
              <tbody>
                {posts.map((p) => {
                  const attached = media.get(p.id) ?? []
                  const needsConfirmation = p.status !== 'publishing' && Boolean(p.publication_uncertain ||
                    (p.status !== 'published' && p.threads_container_id && !p.container_fingerprint))
                  return (
                    <PostRow
                      key={p.id}
                      post={p}
                      media={attached}
                      postId={p.id}
                      status={p.status}
                      contentRevision={p.content_revision}
                      generationRunning={Boolean(p.generation_token)}
                      publicationUncertain={needsConfirmation}
                      canPublish={canPublish}
                      hasMediaId={Boolean(p.threads_media_id)}
                      claudeReady={claudeReady}
                      columnCount={COLUMN_COUNT}
                    >
                      <Td className="whitespace-nowrap">
                        {needsConfirmation ? (
                          <span className="text-xs font-semibold text-destructive">결과 확인 필요</span>
                        ) : p.generation_token ? (
                          <span className="text-xs text-muted-foreground">본문 생성 중</span>
                        ) : <StatusBadge status={p.status} />}
                      </Td>
                      <Td className={NARROW_HIDE}>{POST_TYPE_LABEL[p.type]}</Td>
                      {/* 좁은 화면에서는 폭을 줄여야 표 전체가 화면에 들어온다 */}
                      <Td className="max-w-[120px] sm:max-w-[260px] lg:max-w-[520px] xl:max-w-[420px]">
                        {/* 좁은 화면에서는 썸네일을 본문 위로 올린다 — 옆에 두면 내용이 40px 더 잘린다 */}
                        <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-2">
                          {/* 함께 올라간 사진 — 누르면 크게 본다 */}
                          {attached.length > 0 ? (
                            <div className="shrink-0">
                              <MediaStrip items={attached} size="sm" />
                            </div>
                          ) : null}
                          <div className="min-w-0 flex-1">
                            {comments?.get(p.id) ? (
                              <span className="mb-0.5 block truncate text-[13px] text-muted-foreground">
                                {comments.get(p.id)!.author ? `@${comments.get(p.id)!.author}` : '비공개 사용자'}의 댓글: {comments.get(p.id)!.text?.trim() || '(사진)'}
                              </span>
                            ) : null}
                            <span className="block truncate">
                              {p.text || <span className="text-muted-foreground">—</span>}
                            </span>
                            {p.topic_tag ? (
                              <span className="block truncate text-[13px] text-muted-foreground">
                                #{p.topic_tag}
                              </span>
                            ) : null}
                            {p.error ? (
                              <span className="block truncate font-mono text-[13px] text-destructive">
                                {p.error}
                                {p.attempt_count > 0 ? ` (${p.attempt_count}회 시도)` : ''}
                              </span>
                            ) : null}
                            <details className="mt-1 text-xs">
                              <summary className="cursor-pointer text-primary">본문·오류 전체 보기</summary>
                              <p className="mt-1 whitespace-pre-wrap break-words">{p.text || '(본문 없음)'}</p>
                              {p.link_attachment ? <p className="mt-1 break-all">링크 {p.link_attachment}</p> : null}
                              {p.error ? <p className="mt-1 whitespace-pre-wrap break-words text-destructive">{p.error} ({p.attempt_count}회 시도)</p> : null}
                              {p.reject_reason ? <p className="mt-1 whitespace-pre-wrap break-words">거절 사유: {p.reject_reason}</p> : null}
                            </details>
                            <div className="mt-1 flex flex-wrap gap-2 text-xs">
                              <Link href={recordHref(p)} className="text-primary underline">#{p.id} 기록</Link>
                              {['pending', 'draft'].includes(p.status) ? <Link href={queueHref(p)} className="text-primary underline">승인 큐</Link> : null}
                              {comments?.get(p.id) ? <Link href={`/replies?reply=${comments.get(p.id)!.replyId}#reply-${comments.get(p.id)!.replyId}`} className="text-primary underline">댓글 보기</Link> : null}
                              {p.parent_post_id ? <Link href={`/posts?post=${p.parent_post_id}#post-${p.parent_post_id}`} className="text-primary underline">원글</Link> : null}
                            </div>
                            {/* 좁은 화면에서 숨긴 열을 여기서 대신 보여준다 */}
                            <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground xl:hidden">
                              {formatSeoul(p.published_at ?? p.scheduled_at)}
                              <span aria-hidden>·</span>
                              {POST_TYPE_LABEL[p.type]}
                              <span aria-hidden>·</span>
                              {MEDIA_TYPE_LABEL[p.media_type]}
                              {p.permalink ? (
                                <a
                                  href={p.permalink}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-0.5 text-primary underline"
                                >
                                  <ExternalLink size={11} aria-hidden />
                                  열기
                                </a>
                              ) : null}
                            </span>
                          </div>
                        </div>
                      </Td>
                      <Td className={NARROW_HIDE}>{MEDIA_TYPE_LABEL[p.media_type]}</Td>
                      <Td className={NARROW_HIDE}>
                        <span className="text-xs whitespace-nowrap text-muted-foreground">
                          {formatSeoul(p.published_at ?? p.scheduled_at)}
                        </span>
                      </Td>
                      <Td className={NARROW_HIDE}>
                        {p.permalink ? (
                          <a
                            href={p.permalink}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-primary underline"
                          >
                            <ExternalLink size={12} aria-hidden />
                            열기
                          </a>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </Td>
                    </PostRow>
                  )
                })}
              </tbody>
            </Table>
          </Card>
        )}
      </div>
    </>
  )
}
