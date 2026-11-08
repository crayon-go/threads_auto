import Link from 'next/link'
import { ArrowUpRight, KeyRound, ListChecks, ShoppingBag, Sparkles } from 'lucide-react'
import { Alert, Badge, Card, CardTitle, EmptyState, PageHeader, Stat, StatusBadge } from '@/components/ui'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { getCoupangCredentialStatus } from '@/lib/coupang/credentials'
import { coupangWork, listCoupangPosts, type CoupangListItem } from '@/lib/coupang/posts'
import { coupangBusy, coupangLoginBlockReason } from '@/lib/coupang/session'
import { isMockMode } from '@/lib/env'
import { getSettings, hasToken } from '@/lib/settings'
import { formatSeoul, seoulDateKey, timeAgo } from '@/lib/time'
import { CoupangCreateForm, CoupangLoginForm, CoupangRowActions, RefreshWhileRunning } from './coupang-controls'

export const dynamic = 'force-dynamic'

const ANGLE_LABEL = { crew: '승무원 경험', daily: '일상' } as const

function when(item: CoupangListItem): string {
  if (item.publishedAt) return `${formatSeoul(item.publishedAt)} 게시`
  if (item.scheduledAt) return `${formatSeoul(item.scheduledAt)} 예정`
  return `${timeAgo(item.createdAt)} 생성 · 예약 없음`
}

function LinkStatus({ item }: { item: CoupangListItem }) {
  if (item.status !== 'published') return null
  if (!item.link) return <Badge tone="warn">링크 이어쓰기 대기</Badge>
  if (item.link.status === 'published') {
    return item.link.permalink
      ? <a href={item.link.permalink} target="_blank" rel="noreferrer noopener"><Badge tone="success">링크 이어쓰기 게시됨</Badge></a>
      : <Badge tone="success">링크 이어쓰기 게시됨</Badge>
  }
  if (item.link.status === 'failed') return <Badge tone="danger">링크 이어쓰기 실패</Badge>
  return <Badge tone="info">링크 이어쓰기 올리는 중</Badge>
}

function Row({ item, running, canPublish }: { item: CoupangListItem; running: boolean; canPublish: boolean }) {
  const empty = !item.text
  const before = ['draft', 'pending', 'approved', 'failed'].includes(item.status)
  return (
    <Card as="article">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <StatusBadge status={item.status} />
        {item.angle ? <Badge>{ANGLE_LABEL[item.angle]}</Badge> : null}
        {item.keyword ? <span className="text-xs text-muted-foreground">검색어 {item.keyword}</span> : null}
        <LinkStatus item={item} />
        <span className="ml-auto text-xs text-muted-foreground">{when(item)}</span>
      </div>
      {empty ? (
        <p className="text-[15px] text-muted-foreground">
          {item.generating ? '상품을 고르는 중입니다…' : '예정 시각 30분 전에 상품을 고르고 글을 씁니다.'}
        </p>
      ) : (
        <div className="grid gap-3 md:grid-cols-[1fr_260px]">
          <p className="whitespace-pre-wrap break-words text-[15px]">{item.text}</p>
          <div className="rounded-[var(--radius-md)] bg-muted p-2 text-xs">
            <div className="flex gap-2">
              {item.image ? (
                // 쿠팡 CDN 썸네일 — 관리 화면에서만 보여 준다
                // eslint-disable-next-line @next/next/no-img-element
                <img src={item.image} alt="" width={64} height={64} className="size-16 shrink-0 rounded-[var(--radius-sm)] object-cover" />
              ) : null}
              <div className="min-w-0">
                <p className="break-words font-medium text-foreground">{item.title}</p>
                <p className="tnum text-muted-foreground">
                  {item.price !== null ? `${item.price.toLocaleString('ko-KR')}원` : ''}
                  {item.rating !== null ? ` · ${item.rating}점` : ''}
                  {item.reviews !== null ? ` · 리뷰 ${item.reviews.toLocaleString('ko-KR')}` : ''}
                </p>
              </div>
            </div>
            {item.reason ? <p className="mt-1.5 text-muted-foreground">{item.reason}</p> : null}
            {item.url ? <a href={item.url} target="_blank" rel="noreferrer noopener" className="mt-1 block break-all text-primary underline">{item.url}</a> : null}
          </div>
        </div>
      )}
      {item.publishError || item.error ? <p className="mt-2 text-xs text-destructive">{item.publishError ?? item.error}</p> : null}
      {item.link?.status === 'failed' && item.link.error ? <p className="mt-2 text-xs text-destructive">링크 이어쓰기: {item.link.error}</p> : null}
      <div className="mt-3 flex flex-wrap items-start gap-3 text-xs">
        {before && !empty && !item.generating && !item.publishQueued ? (
          <CoupangRowActions id={item.id} revision={item.revision} running={running} canPublish={canPublish} canRepick />
        ) : null}
        <span className="ml-auto flex flex-wrap gap-3">
          {before ? <Link href={`/queue?post=${item.id}#post-${item.id}`} className="text-primary underline">승인 큐에서 보기</Link> : null}
          {item.permalink ? (
            <a href={item.permalink} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 text-primary underline">
              Threads에서 보기<ArrowUpRight size={12} aria-hidden />
            </a>
          ) : null}
        </span>
      </div>
    </Card>
  )
}

export default function CoupangPage() {
  const creds = getCoupangCredentialStatus()
  const work = coupangWork()
  const running = Boolean(work.running) || coupangBusy()
  // 마지막 작업 결과는 한 시간만 보여 준다 — 지난 실패가 계속 떠 있으면 지금도 문제인 것처럼 보인다
  const recent = work.lastDoneAt !== null && Date.now() - Date.parse(work.lastDoneAt) < 60 * 60_000
  const blocked = coupangLoginBlockReason()
  const items = listCoupangPosts()
  const settings = getSettings()
  const today = seoulDateKey()
  const todays = items.filter((i) => seoulDateKey(new Date(i.publishedAt ?? i.scheduledAt ?? i.createdAt)) === today)
  const perDay = Math.min(settings.coupang_posts_per_day, Math.floor(settings.posts_per_day_max / 2))
  const canPublish = hasToken() || isMockMode()

  return (
    <>
      <PageHeader title="쿠팡글" />
      <RefreshWhileRunning running={running} />
      <div className="flex flex-col gap-3">
        {running ? (
          <Alert tone="info" title={`${work.running ?? '쿠팡 작업'} 진행 중`}>
            {work.startedAt ? `${timeAgo(work.startedAt)} 시작 · ` : ''}쿠팡 창을 화면 밖에 열어 작업합니다.
          </Alert>
        ) : recent && work.lastError ? (
          <Alert tone="danger" title="마지막 쿠팡 작업이 실패했습니다">{work.lastError}</Alert>
        ) : recent && work.lastMessage ? (
          <Alert tone="success">{work.lastMessage}</Alert>
        ) : null}
        {blocked ? <Alert tone="warn">{blocked}</Alert> : null}

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="오늘 쿠팡글" value={`${todays.length}/${perDay}`} sub={perDay ? undefined : '설정에서 꺼져 있음'} />
          <Stat label="승인 대기" value={items.filter((i) => i.status === 'pending' && i.text).length} tone="accent" />
          <Stat label="게시됨" value={items.filter((i) => i.status === 'published').length} />
          <Stat label="링크 누락" value={items.filter((i) => i.status === 'published' && i.link?.status !== 'published').length}
            tone={items.some((i) => i.status === 'published' && i.link?.status === 'failed') ? 'danger' : 'default'} />
        </div>

        <div className="grid gap-3 lg:grid-cols-2">
          <Card as="section">
            <CardTitle icon={KeyRound} action={creds.saved ? <Badge tone="success">저장됨</Badge> : <Badge tone="warn">없음</Badge>}>
              쿠팡파트너스 로그인
            </CardTitle>
            <CoupangLoginForm savedId={creds.id} running={running} />
          </Card>
          <Card as="section">
            <CardTitle icon={Sparkles}>지금 만들기</CardTitle>
            {!creds.saved ? <p className="mb-2 text-xs text-muted-foreground">로그인 정보를 먼저 저장하세요.</p> : null}
            {!isClaudeConfigured() ? <Alert tone="warn">Claude 키가 없어 만들 수 없습니다.</Alert> : null}
            <CoupangCreateForm ready={creds.saved && isClaudeConfigured()} running={running} />
          </Card>
        </div>

        <section className="flex flex-col gap-2">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-muted-foreground">
            <ListChecks size={14} aria-hidden />쿠팡글 목록
          </h2>
          {items.length === 0 ? (
            <Card><EmptyState icon={ShoppingBag} title="아직 쿠팡글이 없습니다" /></Card>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((item) => (
                <li key={item.id} id={`coupang-${item.id}`}><Row item={item} running={running} canPublish={canPublish} /></li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  )
}
