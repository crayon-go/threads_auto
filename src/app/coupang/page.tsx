import Link from 'next/link'
import { ArrowUpRight, BarChart3, ListChecks, ShoppingBag, Sparkles } from 'lucide-react'
import { Alert, Badge, Card, CardTitle, EmptyState, PageHeader, Stat, StatusBadge } from '@/components/ui'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { coupangReady, coupangWork, listCoupangPosts, type CoupangListItem } from '@/lib/coupang/posts'
import { COUPANG_HOOKS, COUPANG_TURNS, type CoupangHook } from '@/lib/coupang/picker'
import { isMockMode } from '@/lib/env'
import { getSettings, hasToken } from '@/lib/settings'
import { formatSeoul, seoulDateKey, timeAgo } from '@/lib/time'
import { CoupangCreateForm, CoupangRowActions, RefreshReportButton, RefreshWhileRunning } from './coupang-controls'
import { adaptiveFashionTurn, coupangClickRates, coupangPerformance, type CoupangPerformance, type PostStats, type RateGroup } from '@/lib/coupang/report'

export const dynamic = 'force-dynamic'

const ANGLE_LABEL = { crew: '승무원 경험', daily: '일상', fashion: '패션' } as const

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

function Row({ item, running, canPublish, stats }: { item: CoupangListItem; running: boolean; canPublish: boolean; stats?: PostStats }) {
  const empty = !item.text
  const before = ['draft', 'pending', 'approved', 'failed'].includes(item.status)
  return (
    <Card as="article">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <StatusBadge status={item.status} />
        {item.angle ? <Badge>{ANGLE_LABEL[item.angle]}</Badge> : null}
        {item.hook && item.hook in COUPANG_HOOKS ? <Badge tone="neutral">{COUPANG_HOOKS[item.hook as CoupangHook].label}</Badge> : null}
        {item.keyword ? <span className="text-xs text-muted-foreground">검색어 {item.keyword}</span> : null}
        <LinkStatus item={item} />
        {/* 이 글 링크의 실적 — 링크 꼬리표로 잇는다 (2026-12-03 Open API 부터 만든 링크) */}
        {stats ? <span className="tnum text-xs text-foreground">클릭 {stats.clicks} · 주문 {stats.orders}{stats.commission ? ` · ${stats.commission.toLocaleString('ko-KR')}원` : ''}</span> : null}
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


const won = (n: number) => `${n.toLocaleString('ko-KR')}원`

/** 최근 30일 실적 — 막대는 날짜별 클릭, 막대 위 점은 그날 올린 쿠팡글 */
/** 조회 1,000회당 클릭 — 무엇이 잘 눌리는지 (2026-12-03). 꼬리표가 붙은 링크부터 쌓인다 */
function ClickRates() {
  const rates = coupangClickRates()
  const fashion = adaptiveFashionTurn(COUPANG_TURNS.fashion)
  const rows: RateGroup[] = [...rates.angles, ...rates.photo, ...(rates.related.posts ? [rates.related] : [])]
  if (!rows.length) return <p className="mt-3 text-xs text-muted-foreground">클릭률은 글 번호를 붙인 링크(12/3~)가 쌓이면 보입니다.</p>
  return (
    <div className="mt-3">
      <p className="mb-1 text-xs font-semibold">조회 1,000회당 클릭</p>
      <ul className="grid gap-1 text-xs sm:grid-cols-2">
        {rows.map((g) => (
          <li key={g.key} className="tnum flex justify-between gap-2 rounded-[var(--radius-sm)] bg-muted px-2 py-1">
            <span>{g.label} <span className="text-muted-foreground">· 글 {g.posts}</span></span>
            <span>{g.perK === null ? '조회 대기' : `${g.perK}회`} <span className="text-muted-foreground">({g.clicks}/{g.views.toLocaleString('ko-KR')})</span></span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-muted-foreground">
        패션 쿠팡글 {fashion.turn.of}개 중 {fashion.turn.take}개{fashion.why ? ` — ${fashion.why}` : ' (기본, 클릭률이 쌓이면 자동 조정)'}
      </p>
    </div>
  )
}

function PerformanceCard({ p, running, ready }: { p: CoupangPerformance; running: boolean; ready: boolean }) {
  const max = Math.max(1, ...p.days.map((d) => d.clicks))
  return (
    <Card as="section">
      <CardTitle icon={BarChart3} action={<RefreshReportButton running={running} ready={ready} />}>
        쿠팡 실적 (최근 30일)
      </CardTitle>
      {p.days.length === 0 ? (
        <p className="text-[15px] text-muted-foreground">아직 받은 실적이 없습니다. 매일 09:30 에 받아 옵니다.</p>
      ) : (
        <>
          <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="클릭" value={p.totals.clicks} sub={p.ours.clicks || p.profile.clicks || p.related.clicks
              ? [p.ours.clicks ? `쿠팡글 ${p.ours.clicks}` : '', p.related.clicks ? `관련 링크 ${p.related.clicks}` : '', p.profile.clicks ? `프로필 ${p.profile.clicks}` : '']
                .filter(Boolean).join(' · ') : undefined} />
            <Stat label="주문" value={p.totals.orders} tone={p.totals.orders ? 'accent' : 'default'} />
            <Stat label="수익" value={won(p.totals.commission)} tone={p.totals.commission ? 'accent' : 'default'} />
            <Stat label="매출" value={won(p.totals.gmv)} />
          </div>
          <div className="flex h-24 items-end gap-[3px]" aria-label="날짜별 클릭">
            {p.days.map((d) => (
              <div key={d.day} className="relative flex h-full min-w-0 flex-1 flex-col justify-end"
                title={`${d.day} · 클릭 ${d.clicks} · 주문 ${d.orders}${d.posts ? ` · 쿠팡글 ${d.posts}개 게시` : ''}`}>
                {d.posts ? <span className="absolute top-0 left-1/2 h-2 w-2 -translate-x-1/2 rounded-full bg-[var(--status-pending)]" /> : null}
                <div className="rounded-t-[2px]" style={{ height: `${Math.max(2, (d.clicks / max) * 80)}%`, background: d.orders ? 'var(--status-published)' : 'var(--chart-1)' }} />
              </div>
            ))}
          </div>
          <p className="mt-1 flex justify-between text-[11px] text-muted-foreground"><span>{p.days[0]?.day}</span><span>{p.days.at(-1)?.day}</span></p>
          <ClickRates />
          <p className="mt-2 text-xs text-muted-foreground">
            주황 점은 쿠팡글을 올린 날, 초록 막대는 주문이 난 날입니다. 합계에는 네이버 블로그·프로필 링크 실적도 들어갑니다.
            {p.fetchedAt ? ` · ${timeAgo(p.fetchedAt)} 받음` : ''}
          </p>
          {p.products.length ? (
            <ul className="mt-2 flex flex-col gap-1 text-xs">
              {p.products.map((r) => (
                <li key={r.productId} className="flex flex-wrap gap-2">
                  <span className="min-w-0 flex-1 truncate">{r.title ?? `상품 ${r.productId}`}</span>
                  <span className="tnum">주문 {r.orders} · {won(r.commission)}</span>
                  {r.postId ? <a href={`#coupang-${r.postId}`} className="text-primary underline">쿠팡글 #{r.postId}</a> : <span className="text-muted-foreground">블로그</span>}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </Card>
  )
}

export default function CoupangPage() {
  const ready = coupangReady()
  const work = coupangWork()
  const running = Boolean(work.running)
  // 마지막 작업 결과는 한 시간만 보여 준다 — 지난 실패가 계속 떠 있으면 지금도 문제인 것처럼 보인다
  const recent = work.lastDoneAt !== null && Date.now() - Date.parse(work.lastDoneAt) < 60 * 60_000
  const items = listCoupangPosts()
  const settings = getSettings()
  const today = seoulDateKey()
  const todays = items.filter((i) => seoulDateKey(new Date(i.publishedAt ?? i.scheduledAt ?? i.createdAt)) === today)
  const canPublish = hasToken() || isMockMode()
  const performance = coupangPerformance()

  return (
    <>
      <PageHeader title="쿠팡 파트너스" />
      <RefreshWhileRunning running={running} />
      <div className="flex flex-col gap-3">
        {running ? (
          <Alert tone="info" title={`${work.running ?? '쿠팡 작업'} 진행 중`}>
            {work.startedAt ? `${timeAgo(work.startedAt)} 시작` : ''}
          </Alert>
        ) : recent && work.lastError ? (
          <Alert tone="danger" title="마지막 쿠팡 작업이 실패했습니다">{work.lastError}</Alert>
        ) : recent && work.lastMessage ? (
          <Alert tone="success">{work.lastMessage}</Alert>
        ) : null}
        {!ready ? <Alert tone="warn" title="쿠팡파트너스 API 키가 없습니다">.env.local 에 COUPANG_ACCESS_KEY, COUPANG_SECRET_KEY 를 넣고 서버를 다시 켜세요.</Alert> : null}

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="오늘 쿠팡글" value={todays.length} sub={settings.coupang_every_days ? `${settings.coupang_every_days}일에 ${settings.coupang_count}개` : '꺼져 있음'} />
          <Stat label="승인 대기" value={items.filter((i) => i.status === 'pending' && i.text).length} tone="accent" />
          <Stat label="게시됨" value={items.filter((i) => i.status === 'published').length} />
          <Stat label="링크 누락" value={items.filter((i) => i.status === 'published' && i.link?.status !== 'published').length}
            tone={items.some((i) => i.status === 'published' && i.link?.status === 'failed') ? 'danger' : 'default'} />
        </div>

        <PerformanceCard p={performance} running={running} ready={ready} />

        <Card as="section">
          <CardTitle icon={Sparkles}>지금 만들기</CardTitle>
          {!isClaudeConfigured() ? <Alert tone="warn">Claude 키가 없어 만들 수 없습니다.</Alert> : null}
          <CoupangCreateForm ready={ready && isClaudeConfigured()} running={running} />
        </Card>

        <section className="flex flex-col gap-2">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-muted-foreground">
            <ListChecks size={14} aria-hidden />쿠팡글 목록
          </h2>
          {items.length === 0 ? (
            <Card><EmptyState icon={ShoppingBag} title="아직 쿠팡글이 없습니다" /></Card>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((item) => (
                <li key={item.id} id={`coupang-${item.id}`}><Row item={item} running={running} canPublish={canPublish} stats={performance.byPost[item.id]} /></li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  )
}
