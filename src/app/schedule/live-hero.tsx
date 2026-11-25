'use client'

/**
 * 스케줄링 관리(와 홈) 맨 위 진행 현황 — 흰 카드 위에 큰 숫자와 굵은 하루 타임라인.
 * 색은 상태 표시에만 쓴다 (2026-11-11 사용자: 그라데이션 하늘 버전은 "괴랄하다" → 밝고 깔끔하게).
 * 데이터는 서버(live-status.tsx)가 계산해 넘긴다 — 여기는 그리기만 한다.
 */
import Link from 'next/link'
import type { ReactNode } from 'react'
import NumberFlow from '@number-flow/react'
import { motion, MotionConfig } from 'motion/react'
import { Cell, Pie, PieChart } from 'recharts'
import {
  AlertTriangle, CalendarClock, CheckCheck, Hourglass, MessageCircle, MessageCircleReply, PenLine, Radar, Send,
  Film, ImageIcon, Plane, ShoppingBag, Sparkles, type LucideIcon,
} from 'lucide-react'
import { PHOTO_COLOR, postKindName, type PostMedia } from './post-kind'

export type HeroTone = 'done' | 'active' | 'ready' | 'wait' | 'todo' | 'bad'
export type HeroPost = { id: number; minute: number; time: string; coupang: boolean; series: boolean; cabin?: boolean; media?: PostMedia; tone: HeroTone; label: string; href: string }
export type HeroReply = { id: number; minute: number; time: string; reply: string }
export type HeroProps = {
  /** 지난 날을 보고 있다 — 지금 선·대기 수·다음 댓글 확인을 숨긴다 */
  past?: boolean
  /** 머리 오른쪽 — 자동화 스위치. 없으면 켜짐/꺼짐 표시만 */
  controls?: ReactNode
  nowMinute: number
  nowLabel: string
  headline: { tone: HeroTone | 'off' | 'reply'; text: string; sub: string | null }
  automation: { posts: boolean; replies: boolean }
  target: number | null
  planned: boolean
  coupangCount: number
  waitingPosts: number
  waitingReplies: number
  nextReplyCheck: { time: string; minute: number | null; sub: string }
  coupangPending: { id: number; label: string }[]
  doneNote: string | null
  posts: HeroPost[]
  replies: HeroReply[]
  from: number
  to: number
}

const TONE: Record<HeroTone, { color: string; icon: LucideIcon; name: string }> = {
  done: { color: '#16a34a', icon: CheckCheck, name: '게시됨' },
  active: { color: '#0284c7', icon: Send, name: '진행 중' },
  ready: { color: '#4f46e5', icon: CalendarClock, name: '승인됨·예약' },
  wait: { color: '#d97706', icon: Hourglass, name: '승인 대기' },
  todo: { color: '#94a3b8', icon: PenLine, name: '아직 안 씀' },
  bad: { color: '#dc2626', icon: AlertTriangle, name: '실패' },
}
const REPLY = '#a21caf'
const COUPANG = '#ea580c'

export function LiveHero(p: HeroProps) {
  const span = Math.max(60, p.to - p.from)
  const pos = (minute: number) => Math.min(100, Math.max(0, ((minute - p.from) / span) * 100))
  const counts = (Object.keys(TONE) as HeroTone[]).map((t) => ({ tone: t, n: p.posts.filter((x) => x.tone === t).length }))
  const published = counts.find((c) => c.tone === 'done')!.n
  const total = Math.max(p.target ?? 0, p.posts.length)
  const ring = total
    ? [...counts.filter((c) => c.n), ...(total > p.posts.length ? [{ tone: 'todo' as const, n: total - p.posts.length }] : [])]
    : [{ tone: 'todo' as const, n: 1 }]
  const headColor = p.headline.tone === 'off' ? '#94a3b8' : p.headline.tone === 'reply' ? REPLY : TONE[p.headline.tone].color
  const ticks: number[] = []
  for (let m = Math.ceil(p.from / 120) * 120; m <= p.to; m += 120) ticks.push(m)

  return (
    <MotionConfig reducedMotion="user">
      <section aria-label="오늘 진행 현황" className="rounded-[var(--radius-lg)] border border-border bg-card p-4 shadow-[var(--shadow-md)] sm:p-5">
        <div className="flex flex-wrap items-start gap-3">
          <div className="order-first flex w-full flex-wrap items-center gap-2 sm:order-last sm:w-auto">
            {p.controls ?? <>
              <Switch on={p.automation.posts} label="게시글" />
              <Switch on={p.automation.replies} label="댓글" />
            </>}
          </div>
          <span className="relative mt-2 flex h-3.5 w-3.5 shrink-0">
            {p.headline.tone !== 'off' ? <motion.span className="absolute inline-flex h-full w-full rounded-full" style={{ background: headColor }}
              animate={{ scale: [1, 2.2], opacity: [0.5, 0] }} transition={{ duration: 1.6, repeat: Infinity, ease: 'easeOut' }} /> : null}
            <span className="relative inline-flex h-3.5 w-3.5 rounded-full" style={{ background: headColor }} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[22px] leading-snug font-bold tracking-tight sm:text-[24px]">{p.headline.text}</p>
            {p.headline.sub ? <p className="mt-0.5 text-[15px] text-muted-foreground">{p.headline.sub}</p> : null}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-[1.2fr_1fr_1fr_1fr_1fr]">
          <div className="col-span-2 flex items-center gap-3 rounded-[var(--radius-lg)] border border-border px-3 py-2 lg:col-span-1">
            <div className="relative h-[84px] w-[84px] shrink-0" role="img" aria-label={`오늘 올림 ${published}/${p.target ?? '?'}`}>
              <PieChart width={84} height={84}>
                <Pie data={ring} dataKey="n" innerRadius={30} outerRadius={40} startAngle={90} endAngle={-270}
                  paddingAngle={ring.length > 1 ? 3 : 0} cornerRadius={4} stroke="none" isAnimationActive animationDuration={800}>
                  {ring.map((r, i) => <Cell key={i} fill={r.tone === 'todo' ? '#e2e8f0' : TONE[r.tone].color} />)}
                </Pie>
              </PieChart>
              <span className="tnum absolute inset-0 flex items-center justify-center font-mono text-[22px] font-bold">
                <NumberFlow value={published} /><span className="text-[15px] text-muted-foreground">/{p.target ?? (p.planned ? '?' : '–')}</span>
              </span>
            </div>
            <span className="flex flex-col gap-0.5">
              <span className="text-[15px] font-semibold">{p.past ? '올림' : '오늘 올림'}</span>
              <span className="text-[14px] text-muted-foreground">{p.target === null ? (p.planned ? '목표 미정' : '아직 계획 전') : `목표 ${p.target}개`}</span>
              {p.coupangCount ? <span className="inline-flex items-center gap-1 text-[14px]" style={{ color: COUPANG }}><ShoppingBag size={14} aria-hidden />쿠팡 {p.coupangCount}개</span> : null}
            </span>
          </div>
          {p.past ? (
            <Stat icon={MessageCircleReply} color={REPLY} label="단 답글" value={p.replies.length} />
          ) : <>
            <Stat icon={Hourglass} color={TONE.wait.color} label="승인 대기 글" value={p.waitingPosts} href="/queue" alert={p.waitingPosts > 0} />
            <Stat icon={MessageCircle} color={TONE.wait.color} label="승인 대기 답글" value={p.waitingReplies} href="/reply-queue" alert={p.waitingReplies > 0} />
            <Stat icon={MessageCircleReply} color={REPLY} label="오늘 단 답글" value={p.replies.length} href="/my-replies" />
            <Stat icon={Radar} color={REPLY} label="다음 댓글 확인" text={p.nextReplyCheck.time} sub={p.nextReplyCheck.sub} />
          </>}
        </div>

        {p.coupangPending.length ? (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[var(--radius-lg)] border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-[15px] text-amber-900">
            <ShoppingBag size={18} aria-hidden />
            <b>쿠팡글 {p.coupangPending.length}개가 승인을 기다립니다</b>
            <span className="flex flex-wrap gap-1.5">
              {p.coupangPending.slice(0, 4).map((c) => (
                <Link key={c.id} href={`/queue?post=${c.id}#post-${c.id}`}
                  className="rounded-full bg-amber-600 px-2.5 py-0.5 text-[14px] font-semibold text-white hover:bg-amber-700">{c.label}</Link>
              ))}
            </span>
          </div>
        ) : null}

        {p.doneNote ? <p className="mt-3 rounded-[var(--radius-lg)] bg-muted px-3.5 py-2.5 text-[15px]">{p.doneNote}</p> : null}

        {/* 하루 타임라인 — 굵은 선 위에 글, 아래 가는 줄에 답글 */}
        <div className="mt-5 px-5">
          <div className="relative h-[86px]">
            <span aria-hidden className="absolute top-[30px] right-0 left-0 h-1.5 -translate-y-1/2 rounded-full bg-slate-200" />
            <span aria-hidden className="absolute top-[30px] left-0 h-1.5 -translate-y-1/2 rounded-full bg-slate-400" style={{ width: `${pos(p.nowMinute)}%` }} />
            {p.past ? null : <NowLine left={pos(p.nowMinute)} label={p.nowLabel} />}
            {p.posts.map((x, i) => <Marker key={x.id} post={x} left={pos(x.minute)} index={i} />)}
          </div>

          <div className="relative h-7">
            <span aria-hidden className="absolute top-1/2 right-0 left-0 h-px bg-border" />
            {p.replies.map((r) => (
              <span key={r.id} title={`${r.time} 답글 · ${r.reply}`}
                className="absolute top-1/2 -mt-[6px] -ml-[6px] h-3 w-3 rounded-full ring-2 ring-white" style={{ left: `${pos(r.minute)}%`, background: REPLY }} />
            ))}
            {!p.past && p.automation.replies && p.nextReplyCheck.minute !== null ? (
              <span title={`다음 댓글 확인 ${p.nextReplyCheck.time}`} className="absolute top-1/2 -mt-[6px] -ml-[6px] h-3 w-3 rotate-45 border-2 bg-card"
                style={{ left: `${pos(p.nextReplyCheck.minute)}%`, borderColor: REPLY }} />
            ) : null}
          </div>

          <div className="relative h-5">
            {ticks.map((m) => (
              <span key={m} className={`tnum absolute -translate-x-1/2 font-mono text-[14px] text-muted-foreground ${m % 240 ? 'max-sm:hidden' : ''}`} style={{ left: `${pos(m)}%` }}>
                {String(m / 60).padStart(2, '0')}시
              </span>
            ))}
          </div>
        </div>

        <ul className="mt-4 flex flex-wrap gap-x-4 gap-y-2 border-t border-border pt-3 text-[14px]">
          {(['done', 'active', 'ready', 'wait', 'todo'] as const).map((t) => {
            const Icon = TONE[t].icon
            return (
              <li key={t} className="inline-flex items-center gap-1.5">
                <span className={`flex h-6 w-6 items-center justify-center rounded-full ${t === 'todo' ? 'border-2 border-dashed bg-card' : 'text-white'}`}
                  style={t === 'todo' ? { borderColor: TONE[t].color, color: TONE[t].color } : { background: TONE[t].color }}>
                  <Icon size={13} aria-hidden />
                </span>
                {TONE[t].name}
              </li>
            )
          })}
          <li className="inline-flex items-center gap-1.5">
            <span className="flex h-6 w-6 items-center justify-center rounded-full text-white" style={{ background: COUPANG }}><ShoppingBag size={13} aria-hidden /></span>쿠팡글
          </li>
          <li className="inline-flex items-center gap-1.5">
            <span className="flex h-6 w-6 items-center justify-center rounded-full text-white" style={{ background: PHOTO_COLOR }}><ImageIcon size={13} aria-hidden /></span>사진 글
          </li>
          <li className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-full" style={{ background: REPLY }} />단 답글</li>
          <li className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rotate-45 border-2" style={{ borderColor: REPLY }} />다음 댓글 확인</li>
        </ul>
      </section>
    </MotionConfig>
  )
}

function Switch({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[14px] font-semibold ${on ? 'bg-green-50 text-green-700 ring-1 ring-green-200' : 'bg-muted text-muted-foreground'}`}>
      <span className={`h-2 w-2 rounded-full ${on ? 'bg-green-600' : 'bg-slate-400'}`} />
      {label} {on ? '켜짐' : '꺼짐'}
    </span>
  )
}

function Stat({ icon: Icon, color, label, value, text, sub, href, alert }: {
  icon: LucideIcon; color: string; label: string; value?: number; text?: string; sub?: string; href?: string; alert?: boolean
}) {
  const body = (
    <div className={`flex h-full flex-col gap-1 rounded-[var(--radius-lg)] border px-3 py-2.5 transition ${alert ? 'border-amber-300 bg-amber-50' : 'border-border'} ${href ? 'hover:bg-muted' : ''}`}>
      <span className="flex items-center gap-1.5 text-[14px] text-muted-foreground">
        <span className="flex h-6 w-6 items-center justify-center rounded-md" style={{ background: `color-mix(in srgb, ${color} 14%, transparent)`, color }}>
          <Icon size={14} aria-hidden />
        </span>
        {label}
      </span>
      <span className="tnum font-mono text-[28px] leading-tight font-bold" style={alert ? { color } : undefined}>
        {value !== undefined ? <NumberFlow value={value} /> : text}
      </span>
      {sub ? <span className="line-clamp-2 text-[13px] leading-tight text-muted-foreground">{sub}</span> : null}
    </div>
  )
  return href ? <Link href={href} className="block rounded-[var(--radius-lg)]">{body}</Link> : body
}

function Marker({ post, left, index }: { post: HeroPost; left: number; index: number }) {
  const tone = TONE[post.tone]
  const Icon = tone.icon
  const todo = post.tone === 'todo'
  return (
    <motion.div className="absolute top-[10px] flex -translate-x-1/2 flex-col items-center gap-1" style={{ left: `${left}%` }}
      initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }}
      transition={{ delay: 0.1 + index * 0.06, type: 'spring', stiffness: 380, damping: 24 }}>
      <Link href={post.href} title={`${post.time} ${postKindName(post)} #${post.id} · ${post.label}`}
        className={`relative flex h-10 w-10 items-center justify-center rounded-full shadow-[var(--shadow-md)] transition hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${todo ? 'border-2 border-dashed bg-card' : 'text-white ring-4 ring-white'}`}
        style={todo ? { borderColor: tone.color, color: tone.color } : { background: tone.color }}>
        {post.tone === 'active' ? (
          <motion.span aria-hidden className="absolute inset-0 rounded-full" style={{ background: tone.color }}
            animate={{ scale: [1, 1.6], opacity: [0.5, 0] }} transition={{ duration: 1.4, repeat: Infinity }} />
        ) : null}
        <Icon size={18} aria-hidden className="relative" />
        {post.coupang || post.series || post.cabin ? (
          <span className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full text-white ring-2 ring-white"
            style={{ background: post.coupang ? COUPANG : post.series ? '#db2777' : '#0e7490' }}>
            {post.coupang ? <ShoppingBag size={11} aria-hidden /> : post.series ? <Sparkles size={11} aria-hidden /> : <Plane size={11} aria-hidden />}
          </span>
        ) : post.media === 'image' || post.media === 'video' ? (
          // 사진·영상이 붙은 일반글 (2026-11-24 사용자: 사진이 올라가는지 보이게)
          <span className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full text-white ring-2 ring-white"
            style={{ background: PHOTO_COLOR }}>
            {post.media === 'video' ? <Film size={11} aria-hidden /> : <ImageIcon size={11} aria-hidden />}
          </span>
        ) : null}
        <span className="sr-only">{post.label}</span>
      </Link>
      <span className="tnum font-mono text-[14px] font-semibold max-sm:hidden">{post.time}</span>
    </motion.div>
  )
}

function NowLine({ left, label }: { left: number; label: string }) {
  return (
    <motion.span aria-hidden className="absolute -top-2 bottom-0 flex -translate-x-1/2 flex-col items-center"
      initial={false} animate={{ left: `${left}%` }} transition={{ type: 'spring', stiffness: 120, damping: 20 }}>
      <span className="tnum rounded-full bg-slate-900 px-2 font-mono whitespace-nowrap text-[12px] leading-5 font-bold text-white">지금<span className="max-sm:hidden"> {label}</span></span>
      <span className="w-0.5 flex-1 bg-slate-900" />
    </motion.span>
  )
}
