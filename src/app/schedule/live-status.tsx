import Link from 'next/link'
import { Activity, CalendarCheck2, CircleDot, Clock, MessageCircle, ShoppingBag } from 'lucide-react'
import { Badge, Card } from '@/components/ui'
import { postStage, type ScheduleOverview, type TimelinePost } from '@/lib/services/schedule-overview'
import { formatSeoul, parseDbTime, seoulDateKey, seoulParts, timeAgo } from '@/lib/time'

const TONE_COLOR = {
  done: 'var(--status-published)',
  active: 'var(--status-publishing)',
  ready: 'var(--chart-1)',
  wait: 'var(--status-pending)',
  todo: 'var(--status-draft)',
  bad: 'var(--status-failed)',
} as const

const hhmm = (iso: string | null) => {
  const d = iso ? parseDbTime(iso) : null
  if (!d) return '—'
  const p = seoulParts(d)
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}
const minuteOf = (iso: string) => {
  const p = seoulParts(parseDbTime(iso) ?? new Date(iso))
  return p.hour * 60 + p.minute
}

function Tile({ label, value, sub, tone, href }: { label: string; value: string | number; sub?: string; tone?: string; href?: string }) {
  const body = (
    <div className="flex h-full flex-col rounded-[var(--radius-md)] border border-border bg-card px-3 py-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="tnum font-mono text-xl leading-tight font-semibold" style={tone ? { color: tone } : undefined}>{value}</span>
      {sub ? <span className="text-xs text-muted-foreground">{sub}</span> : null}
    </div>
  )
  return href ? <Link href={href} className="block hover:brightness-95">{body}</Link> : body
}

/** 오늘 하루를 가로 막대로 — 위 줄은 글, 아래 줄은 답글과 다음 댓글 확인. 빨간 선이 지금 */
function Timeline({ o, startHour, endHour, now, repliesOn }: { o: ScheduleOverview; startHour: number; endHour: number; now: Date; repliesOn: boolean }) {
  const from = Math.min(startHour, ...o.posts.map((p) => Math.floor(minuteOf(p.at) / 60))) * 60
  const to = Math.max(endHour, ...o.posts.map((p) => Math.ceil(minuteOf(p.at) / 60))) * 60
  const pos = (minute: number) => `${Math.min(100, Math.max(0, ((minute - from) / (to - from)) * 100))}%`
  const nowMinute = minuteOf(now.toISOString())
  const ticks: number[] = []
  for (let m = Math.ceil(from / 180) * 180; m <= to; m += 180) ticks.push(m)
  const lane = 'relative h-9 rounded-[var(--radius-md)] bg-muted'
  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-[44px_1fr] items-center gap-2">
        <span className="text-xs text-muted-foreground">글</span>
        <div className={lane}>
          {o.posts.map((p) => <Marker key={p.id} p={p} left={pos(minuteOf(p.at))} now={now} />)}
          <NowLine left={pos(nowMinute)} />
        </div>
      </div>
      <div className="grid grid-cols-[44px_1fr] items-center gap-2">
        <span className="text-xs text-muted-foreground">댓글</span>
        <div className={`${lane} h-6`}>
          {o.replies.map((r) => (
            <span key={r.id} title={`${hhmm(r.at)} 답글 · ${r.reply}`} className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{ left: pos(minuteOf(r.at)), background: 'var(--chart-4)' }} />
          ))}
          {repliesOn && o.nextReplyCheck && seoulDateKey(parseDbTime(o.nextReplyCheck)!) === o.dayKey && minuteOf(o.nextReplyCheck) <= to ? (
            <span title={`다음 댓글 확인 ${hhmm(o.nextReplyCheck)}`} className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border-2 bg-card"
              style={{ left: pos(minuteOf(o.nextReplyCheck)), borderColor: 'var(--chart-4)' }} />
          ) : null}
          <NowLine left={pos(nowMinute)} />
        </div>
      </div>
      <div className="relative ml-[52px] h-4 text-[11px] text-muted-foreground">
        {ticks.map((m) => <span key={m} className="tnum absolute -translate-x-1/2 font-mono" style={{ left: pos(m) }}>{String(m / 60).padStart(2, '0')}시</span>)}
      </div>
      <p className="ml-[52px] flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        {(['done', 'active', 'ready', 'wait', 'todo'] as const).map((t) => (
          <span key={t} className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: TONE_COLOR[t] }} />
            {{ done: '게시됨', active: '진행 중', ready: '승인됨·예약', wait: '승인 대기', todo: '아직 안 씀' }[t]}</span>
        ))}
        <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-[2px] border border-current" />쿠팡글</span>
        <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: 'var(--chart-4)' }} />단 답글</span>
        <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rotate-45 border" style={{ borderColor: 'var(--chart-4)' }} />다음 댓글 확인</span>
        <span className="inline-flex items-center gap-1"><span className="h-2.5 w-0.5 bg-[var(--status-failed)]" />지금</span>
      </p>
    </div>
  )
}

function Marker({ p, left, now }: { p: TimelinePost; left: string; now: Date }) {
  const stage = postStage(p, now)
  const color = TONE_COLOR[stage.tone]
  return (
    <Link href={p.status === 'published' ? `/posts?post=${p.id}#post-${p.id}` : `/queue?post=${p.id}#post-${p.id}`}
      title={`${hhmm(p.at)} ${p.coupang ? '쿠팡글' : p.series ? '스하리 프로젝트' : '일반글'} #${p.id} · ${stage.label}`}
      className={`absolute top-1/2 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center border-2 text-white ${p.coupang ? 'rounded-[6px]' : 'rounded-full'} ${stage.tone === 'active' ? 'animate-pulse' : ''}`}
      style={{ left, borderColor: color, background: stage.tone === 'todo' ? 'var(--c-card)' : color }}>
      {p.coupang ? <ShoppingBag size={12} aria-hidden style={stage.tone === 'todo' ? { color } : undefined} /> : null}
    </Link>
  )
}

const NowLine = ({ left }: { left: string }) => (
  <span aria-hidden className="absolute top-0 bottom-0 w-0.5 -translate-x-1/2 bg-[var(--status-failed)]" style={{ left }} />
)

export function LiveStatus({ o, automation, startHour, endHour, now = new Date() }: {
  o: ScheduleOverview; automation: { posts: boolean; replies: boolean }; startHour: number; endHour: number; now?: Date
}) {
  const schedulerOn = automation.posts || automation.replies
  const published = o.posts.filter((p) => p.status === 'published').length
  const remaining = o.posts.filter((p) => p.status !== 'published')
  const coupangCount = o.posts.filter((p) => p.coupang).length
  const next = remaining.find((p) => (parseDbTime(p.at)?.getTime() ?? 0) >= now.getTime() - 5 * 60_000) ?? remaining[0]
  const done = o.planned && o.target !== null && remaining.length === 0

  // 지금 한 줄 — 하고 있는 일, 없으면 다음 일
  const headline = !schedulerOn
    ? { tone: 'var(--status-draft)', text: '게시글·댓글 자동화가 모두 꺼져 있어 아무것도 자동으로 돌지 않습니다', sub: '아래 스위치로 켜세요' }
    : o.held.replies && o.held.resumeAt
      ? { tone: 'var(--status-pending)', text: `게시 가능 시간이 끝나 답글 ${o.held.replies}개가 기다리는 중`, sub: `${formatSeoul(o.held.resumeAt)}에 순서대로 이어서 올립니다` }
    : o.running.length
      ? { tone: 'var(--status-publishing)', text: `지금 ${o.running.join(' · ')}`, sub: null }
      : !automation.posts
        ? { tone: 'var(--chart-4)', text: '댓글만 자동으로 챙기는 중 — 게시글 자동화는 꺼져 있습니다', sub: o.nextReplyCheck ? `다음 댓글 확인 ${hhmm(o.nextReplyCheck)}` : null }
      : next
        ? { tone: 'var(--status-published)', text: `대기 중 — 다음은 ${hhmm(next.at)} ${next.coupang ? '쿠팡글' : '일반글'} #${next.id}`, sub: postStage(next, now).label }
        : { tone: 'var(--status-published)', text: '대기 중 — 오늘 올릴 글은 다 처리했습니다', sub: o.nextReplyCheck ? `다음 댓글 확인 ${hhmm(o.nextReplyCheck)}` : null }

  return (
    <Card as="section" className="border-2 border-primary/40">
      <div className="mb-3 flex flex-wrap items-start gap-3">
        <span className="relative mt-1.5 flex h-3 w-3 shrink-0">
          {schedulerOn ? <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60" style={{ background: headline.tone }} /> : null}
          <span className="relative inline-flex h-3 w-3 rounded-full" style={{ background: headline.tone }} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[17px] font-semibold leading-snug">{headline.text}</p>
          {headline.sub ? <p className="text-xs text-muted-foreground">{headline.sub}</p> : null}
        </div>
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <Badge tone={automation.posts ? 'success' : 'neutral'} icon={Activity}>게시글 {automation.posts ? '켜짐' : '꺼짐'}</Badge>
          <Badge tone={automation.replies ? 'success' : 'neutral'} icon={Activity}>댓글 {automation.replies ? '켜짐' : '꺼짐'}</Badge>
          {formatSeoul(now.toISOString())} 기준 · 20초마다 새로 읽음
        </span>
      </div>

      <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Tile label="오늘 목표" value={o.target === null ? (o.planned ? '?' : '계획 전') : `${o.target}개`}
          sub={o.target !== null ? `쿠팡 ${coupangCount}개 포함` : '스케줄러가 세웁니다'} />
        <Tile label="올림" value={published} tone="var(--status-published)" sub={`남은 예약 ${remaining.length}개`} />
        <Tile label="승인 대기 글" value={o.waiting.posts} tone={o.waiting.posts ? 'var(--status-pending)' : undefined} href="/queue" sub="승인해야 올라감" />
        <Tile label="승인 대기 답글" value={o.waiting.replies} tone={o.waiting.replies ? 'var(--status-pending)' : undefined} href="/reply-queue" />
        <Tile label="오늘 단 답글" value={o.replies.length} tone="var(--chart-4)" href="/my-replies" />
        <Tile label="다음 댓글 확인" value={automation.replies ? hhmm(o.nextReplyCheck) : '꺼짐'}
          sub={`${o.freshReplyCheck ? '새 글 직후라 15분마다 · ' : ''}${o.lastReplyCheck ? `마지막 ${timeAgo(o.lastReplyCheck)}` : '아직 확인 안 함'}`} />
      </div>

      {o.coupangPending.length ? (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[var(--radius-md)] border border-[var(--status-pending)] px-3 py-2 text-[15px]"
          style={{ background: 'color-mix(in srgb, var(--status-pending) 10%, transparent)' }}>
          <ShoppingBag size={16} aria-hidden className="text-[var(--status-pending)]" />
          <b>쿠팡글 {o.coupangPending.length}개가 승인을 기다립니다</b>
          <span className="text-xs text-muted-foreground">자동 게시를 켜도 쿠팡글은 승인해야 올라갑니다</span>
          <span className="flex flex-wrap gap-2 text-xs">
            {o.coupangPending.slice(0, 4).map((c) => (
              <Link key={c.id} href={`/queue?post=${c.id}#post-${c.id}`} className="text-primary underline">
                #{c.id}{c.at ? ` ${hhmm(c.at)} 예정` : ''}
              </Link>
            ))}
          </span>
        </div>
      ) : null}

      {done ? (
        <p className="mb-3 rounded-[var(--radius-md)] bg-muted px-3 py-2 text-[15px]">
          {o.target === 0
            ? '오늘은 쉬는 날로 뽑혔습니다 — 하루 글 수는 매일 최소~최대 사이에서 뽑습니다.'
            : `오늘 목표 ${o.target}개를 다 채워 더 올리지 않습니다 — 하루 글 수는 매일 최소~최대 사이에서 뽑습니다.`}
        </p>
      ) : null}

      <Timeline o={o} startHour={startHour} endHour={endHour} now={now} repliesOn={automation.replies} />

      <div className="mt-4 grid gap-3 lg:grid-cols-3">
        <section className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-1.5 text-[15px] font-semibold"><CalendarCheck2 size={15} aria-hidden />오늘 글</h3>
          {o.posts.length === 0 ? <p className="text-xs text-muted-foreground">{o.planned ? '오늘 올릴 글이 없습니다.' : '아직 오늘 계획이 없습니다.'}</p> : (
            <ol className="flex flex-col gap-1">
              {o.posts.map((p) => {
                const stage = postStage(p, now)
                return (
                  <li key={p.id} className="flex items-start gap-2 rounded-[var(--radius-md)] bg-muted px-2 py-1.5">
                    <span className="tnum w-11 shrink-0 font-mono text-[15px] font-semibold">{hhmm(p.at)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5 text-xs">
                        {p.coupang ? <Badge tone="warn" icon={ShoppingBag}>쿠팡</Badge> : p.series ? <Badge tone="info">스하리</Badge> : <Badge>일반</Badge>}
                        <span className="font-semibold" style={{ color: TONE_COLOR[stage.tone] }}>{stage.label}</span>
                      </span>
                      <span className="line-clamp-1 text-xs text-muted-foreground">
                        {p.text ? `${p.title ? `${p.title} · ` : ''}${p.text.split('\n')[0]}` : '아직 쓰지 않음'}
                      </span>
                      {p.error && p.status !== 'published' ? <span className="line-clamp-2 text-xs text-destructive">{p.error}</span> : null}
                    </span>
                    <Link href={p.status === 'published' ? `/posts?post=${p.id}#post-${p.id}` : `/queue?post=${p.id}#post-${p.id}`} className="shrink-0 text-xs text-primary underline">#{p.id}</Link>
                  </li>
                )
              })}
            </ol>
          )}
        </section>

        <section className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-1.5 text-[15px] font-semibold"><MessageCircle size={15} aria-hidden />오늘 단 답글</h3>
          {o.replies.length === 0 ? <p className="text-xs text-muted-foreground">오늘 단 답글이 없습니다.</p> : (
            <ol className="flex flex-col gap-1">
              {o.replies.slice(0, 8).map((r) => (
                <li key={r.id} className="flex items-start gap-2 rounded-[var(--radius-md)] bg-muted px-2 py-1.5 text-xs">
                  <span className="tnum w-11 shrink-0 font-mono text-[15px] font-semibold">{hhmm(r.at)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-1 text-muted-foreground">{r.author ? `@${r.author}` : '댓글'}: {r.comment ?? '(내용 없음)'}</span>
                    <span className="line-clamp-1">↳ {r.reply}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-1.5 text-[15px] font-semibold"><Clock size={15} aria-hidden />최근 활동
            <Link href="/logs" className="ml-auto text-xs font-normal text-primary underline">활동 로그</Link></h3>
          <ol className="flex flex-col gap-1">
            {o.activity.slice(0, 8).map((a, i) => (
              <li key={`${a.at}-${i}`} className="flex items-start gap-2 text-xs">
                <CircleDot size={12} aria-hidden className="mt-0.5 shrink-0"
                  style={{ color: a.level === 'error' ? 'var(--status-failed)' : a.level === 'warn' ? 'var(--status-pending)' : 'var(--status-draft)' }} />
                <span className="w-14 shrink-0 text-muted-foreground">{timeAgo(a.at)}</span>
                <span className="line-clamp-2 min-w-0 flex-1">{a.message}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </Card>
  )
}
