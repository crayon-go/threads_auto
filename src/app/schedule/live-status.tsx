import Link from 'next/link'
import { ArrowUpRight, CalendarCheck2, CircleDot, Clock, Film, ImageIcon, MessageCircle, Plane, ShoppingBag, Sparkles } from 'lucide-react'
import { Card } from '@/components/ui'
import { postStage, type ScheduleOverview } from '@/lib/services/schedule-overview'
import { formatSeoul, parseDbTime, seoulDateKey, seoulParts, timeAgo } from '@/lib/time'
import { AutomationToggles } from '../settings/operation-panel'
import { LiveHero, type HeroProps, type HeroTone } from './live-hero'
import { normalLabel, PHOTO_COLOR, postKindName } from './post-kind'

/** 아래 목록의 상태 색 — 밝은 카드 위라 진한 토큰을 쓴다 (위 하늘 패널은 live-hero 의 밝은 색) */
const TONE_COLOR: Record<HeroTone, string> = {
  done: 'var(--status-published)',
  active: 'var(--status-publishing)',
  ready: 'var(--chart-1)',
  wait: 'var(--status-pending)',
  todo: 'var(--status-draft)',
  bad: 'var(--status-failed)',
}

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
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토']
/** '11월 12일 (목)' */
export function dayLabel(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  return `${m}월 ${d}일 (${WEEKDAY[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`
}
const postHref = (p: { id: number; status: string }) => p.status === 'published' ? `/posts?post=${p.id}#post-${p.id}` : `/queue?post=${p.id}#post-${p.id}`

export function LiveStatus({ o, automation, switches, startHour, endHour, now = new Date() }: {
  o: ScheduleOverview; automation: { posts: boolean; replies: boolean }; startHour: number; endHour: number; now?: Date
  /** 저장된 스위치 값 — 주면 머리에 켜고 끄는 스위치를 단다 */
  switches?: { posts: boolean; replies: boolean }
}) {
  const schedulerOn = automation.posts || automation.replies
  const past = !o.isToday
  // 지난 날은 그날 끝난 대로 — 안 올라간 글은 '올리지 않음'
  const stageOf = (p: ScheduleOverview['posts'][number]) => !past ? postStage(p, now)
    : p.status === 'published' ? { label: '게시됨', tone: 'done' as const }
      : p.status === 'failed' ? { label: '실패', tone: 'bad' as const }
        : { label: '올리지 않음', tone: 'todo' as const }
  const day = dayLabel(o.dayKey)
  const published = o.posts.filter((p) => p.status === 'published').length
  const remaining = o.posts.filter((p) => p.status !== 'published')
  const next = remaining.find((p) => (parseDbTime(p.at)?.getTime() ?? 0) >= now.getTime() - 5 * 60_000) ?? remaining[0]
  const done = o.planned && o.target !== null && remaining.length === 0

  // 지금 한 줄 — 하고 있는 일, 없으면 다음 일
  const headline: HeroProps['headline'] = past
    ? { tone: 'done', text: `${day} 기록`, sub: `글 ${published}개를 올리고 답글 ${o.replies.length}개를 달았습니다` }
    : !schedulerOn
    ? { tone: 'off', text: '게시글·댓글 자동화가 모두 꺼져 있습니다', sub: '아래 스위치로 켜세요' }
    : o.held.replies && o.held.resumeAt
      ? { tone: 'wait', text: `게시 가능 시간이 끝나 답글 ${o.held.replies}개가 기다리는 중`, sub: `${formatSeoul(o.held.resumeAt)}에 순서대로 이어서 올립니다` }
    : o.running.length
      ? { tone: 'active', text: `지금 ${o.running.join(' · ')}`, sub: null }
      : !automation.posts
        ? { tone: 'reply', text: '댓글만 자동으로 챙기는 중', sub: '게시글 자동화는 꺼져 있습니다' }
      : next
        ? { tone: 'done', text: `다음은 ${hhmm(next.at)} ${postKindName(next)}`, sub: postStage(next, now).label }
        : { tone: 'done', text: '오늘 올릴 글은 다 처리했습니다', sub: null }

  const nowMinute = minuteOf(now.toISOString())
  const from = Math.min(startHour, ...o.posts.map((p) => Math.floor(minuteOf(p.at) / 60))) * 60
  const to = Math.max(endHour, ...o.posts.map((p) => Math.ceil(minuteOf(p.at) / 60))) * 60
  const nextCheckToday = o.nextReplyCheck && seoulDateKey(parseDbTime(o.nextReplyCheck)!) === o.dayKey ? minuteOf(o.nextReplyCheck) : null

  const hero: HeroProps = {
    past,
    controls: switches ? <AutomationToggles postsOn={switches.posts} repliesOn={switches.replies} /> : undefined,
    nowMinute: past ? to : nowMinute,
    nowLabel: hhmm(now.toISOString()),
    headline,
    automation,
    target: o.target,
    planned: o.planned,
    coupangCount: o.posts.filter((p) => p.coupang).length,
    waitingPosts: o.waiting.posts,
    waitingReplies: o.waiting.replies,
    nextReplyCheck: {
      time: automation.replies ? hhmm(o.nextReplyCheck) : '꺼짐',
      minute: automation.replies && nextCheckToday !== null && nextCheckToday <= to ? nextCheckToday : null,
      sub: `${o.freshReplyCheck ? '새 글 직후 15분마다 · ' : ''}${o.lastReplyCheck ? `마지막 ${timeAgo(o.lastReplyCheck)}` : '아직 확인 안 함'}`,
    },
    coupangPending: past ? [] : o.coupangPending.map((c) => ({ id: c.id, label: `#${c.id}${c.at ? ` ${hhmm(c.at)}` : ''}` })),
    doneNote: done && !past
      ? o.target === 0 ? '오늘은 쉬는 날로 뽑혔습니다.' : `오늘 목표 ${o.target}개를 다 채웠습니다.`
      : null,
    posts: o.posts.map((p) => {
      const stage = stageOf(p)
      return { id: p.id, minute: minuteOf(p.at), time: hhmm(p.at), coupang: p.coupang, series: p.series, cabin: p.cabin, media: p.media, tone: stage.tone, label: stage.label, href: postHref(p) }
    }),
    replies: o.replies.map((r) => ({ id: r.id, minute: minuteOf(r.at), time: hhmm(r.at), reply: r.reply })),
    from,
    to,
  }

  return (
    <div className="flex flex-col gap-3">
      <LiveHero {...hero} />

      <div className="grid gap-3 lg:grid-cols-3">
        <Card as="section" className="flex flex-col gap-2">
          <ListTitle icon={CalendarCheck2}>{past ? '이날 글' : '오늘 글'}</ListTitle>
          {o.posts.length === 0 ? <p className="text-xs text-muted-foreground">{past ? '이날 올린 글이 없습니다.' : o.planned ? '오늘 올릴 글이 없습니다.' : '아직 오늘 계획이 없습니다.'}</p> : (
            <ol className="flex flex-col gap-1.5">
              {o.posts.map((p) => {
                const stage = stageOf(p)
                const color = TONE_COLOR[stage.tone]
                return (
                  <li key={p.id}>
                    {(() => {
                      const body = (
                        <>
                          <span className="tnum w-12 shrink-0 font-mono text-[17px] font-bold">{hhmm(p.at)}</span>
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-1.5 text-xs">
                              {p.coupang ? <Kind color="#e8590c" icon={ShoppingBag}>쿠팡</Kind> : p.series ? <Kind color="#db2777" icon={Sparkles}>스하리</Kind> : p.cabin ? <Kind color="#0e7490" icon={Plane}>기내 TMI</Kind>
                                : p.media === 'image' || p.media === 'video'
                                  ? <Kind color={PHOTO_COLOR} icon={p.media === 'video' ? Film : ImageIcon}>{normalLabel(p.media)}</Kind>
                                  : <Kind color="var(--c-muted-foreground)">{normalLabel(p.media)}</Kind>}
                              <span className="font-semibold" style={{ color }}>{stage.label}</span>
                            </span>
                            <span className="line-clamp-1 text-xs text-muted-foreground">
                              {p.text ? `${p.title ? `${p.title} · ` : ''}${p.text.split('\n')[0]}` : '아직 쓰지 않음'}
                            </span>
                            {p.error && p.status !== 'published' ? <span className="line-clamp-2 text-xs text-destructive">{p.error}</span> : null}
                          </span>
                          {p.permalink ? <ArrowUpRight size={14} aria-hidden className="mt-1 shrink-0 text-muted-foreground" /> : null}
                        </>
                      )
                      const row = 'flex items-start gap-2.5 rounded-xl border-l-4 px-2.5 py-2 transition hover:brightness-95'
                      // 올라간 글은 Threads 로 바로 — 배경은 '오늘 단 답글' 의 열어 본 답글과 같은 짙은 파랑 (2026-11-13 사용자)
                      return p.permalink ? (
                        <a href={p.permalink} target="_blank" rel="noreferrer noopener" title="Threads에서 이 글 보기"
                          className={`${row} bg-[#d3dffa] focus-visible:outline-2 focus-visible:outline-primary`} style={{ borderLeftColor: color }}>{body}</a>
                      ) : (
                        <Link href={postHref(p)} className={`${row} bg-muted`} style={{ borderLeftColor: color }}>{body}</Link>
                      )
                    })()}
                  </li>
                )
              })}
            </ol>
          )}
        </Card>

        <Card as="section" className="flex flex-col gap-2">
          <ListTitle icon={MessageCircle}>{past ? '이날 단 답글' : '오늘 단 답글'}</ListTitle>
          {o.replies.length === 0 ? <p className="text-xs text-muted-foreground">{past ? '이날' : '오늘'} 단 답글이 없습니다.</p> : (
            <ol className="flex flex-col gap-1.5">
              {o.replies.slice(0, past ? 20 : 8).map((r) => {
                const body = (
                  <>
                    <span className="tnum w-12 shrink-0 font-mono text-[17px] font-bold">{hhmm(r.at)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-1 text-muted-foreground">{r.author ? `@${r.author}` : '댓글'}: {r.comment ?? '(내용 없음)'}</span>
                      <span className="line-clamp-1">↳ {r.reply}</span>
                    </span>
                    {r.permalink ? <ArrowUpRight size={14} aria-hidden className="mt-1 shrink-0 text-muted-foreground" /> : null}
                  </>
                )
                // 한 번 열어 본 답글은 배경이 짙어진다 — 브라우저의 방문 기록(:visited)이라 따로 저장하지 않는다 (2026-11-13 사용자)
                const row = 'flex items-start gap-2.5 rounded-xl border-l-4 border-l-[var(--chart-4)] bg-muted px-2.5 py-2 text-xs'
                return (
                  <li key={r.id}>
                    {r.permalink ? (
                      <a href={r.permalink} target="_blank" rel="noreferrer noopener" title="Threads에서 이 답글 보기"
                        className={`${row} transition visited:bg-[#d3dffa] hover:brightness-95 focus-visible:outline-2 focus-visible:outline-primary`}>{body}</a>
                    ) : <div className={row}>{body}</div>}
                  </li>
                )
              })}
            </ol>
          )}
        </Card>

        <Card as="section" className="flex flex-col gap-2">
          <ListTitle icon={Clock} action={<Link href="/logs" className="text-xs font-normal text-primary underline">활동 로그</Link>}>{past ? '이날 활동' : '최근 활동'}</ListTitle>
          <ol className="flex flex-col gap-1.5">
            {o.activity.length === 0 ? <li className="text-xs text-muted-foreground">기록된 활동이 없습니다.</li> : null}
            {o.activity.slice(0, past ? 30 : 8).map((a, i) => (
              <li key={`${a.at}-${i}`} className="flex items-start gap-2 text-xs">
                <CircleDot size={14} aria-hidden className="mt-1 shrink-0"
                  style={{ color: a.level === 'error' ? 'var(--status-failed)' : a.level === 'warn' ? 'var(--status-pending)' : 'var(--status-published)' }} />
                <span className="tnum w-14 shrink-0 text-muted-foreground">{past ? hhmm(a.at) : timeAgo(a.at)}</span>
                <span className="line-clamp-2 min-w-0 flex-1">{a.message}</span>
              </li>
            ))}
          </ol>
        </Card>
      </div>
    </div>
  )
}

function ListTitle({ icon: Icon, children, action }: { icon: typeof Clock; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <h3 className="flex items-center gap-2 text-[17px] font-bold">
      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon size={16} aria-hidden /></span>
      {children}
      {action ? <span className="ml-auto">{action}</span> : null}
    </h3>
  )
}

function Kind({ color, icon: Icon, children }: { color: string; icon?: typeof Clock; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full px-2 py-px text-[13px] font-semibold text-white" style={{ background: color }}>
      {Icon ? <Icon size={12} aria-hidden /> : null}{children}
    </span>
  )
}
