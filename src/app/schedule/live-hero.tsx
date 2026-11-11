'use client'

/**
 * 스케줄링 관리 맨 위 진행 현황 — 지금 시각의 하늘색 위에 오늘 하루를 띠로 그린다.
 * 띠 배경도 시간대별 하늘색이라, 글이 아침·낮·저녁·밤 중 언제 올라가는지 색으로 읽힌다.
 * 데이터는 서버(live-status.tsx)가 계산해 넘긴다 — 여기는 그리기만 한다.
 */
import Link from 'next/link'
import NumberFlow from '@number-flow/react'
import { motion, MotionConfig } from 'motion/react'
import { Cell, Pie, PieChart } from 'recharts'
import {
  AlertTriangle, CalendarClock, CheckCheck, Hourglass, MessageCircle, MessageCircleReply, PenLine, Radar, Send,
  ShoppingBag, Sparkles, type LucideIcon,
} from 'lucide-react'

export type HeroTone = 'done' | 'active' | 'ready' | 'wait' | 'todo' | 'bad'
export type HeroPost = { id: number; minute: number; time: string; coupang: boolean; series: boolean; tone: HeroTone; label: string; href: string }
export type HeroReply = { id: number; minute: number; time: string; reply: string }
export type HeroProps = {
  hour: number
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
  done: { color: '#34d399', icon: CheckCheck, name: '게시됨' },
  active: { color: '#38bdf8', icon: Send, name: '진행 중' },
  ready: { color: '#a5b4fc', icon: CalendarClock, name: '승인됨·예약' },
  wait: { color: '#fbbf24', icon: Hourglass, name: '승인 대기' },
  todo: { color: 'rgba(255,255,255,0.55)', icon: PenLine, name: '아직 안 씀' },
  bad: { color: '#f87171', icon: AlertTriangle, name: '실패' },
}
const REPLY = '#f0abfc'
const COUPANG = '#ff7a59'

/** 한국 시각(시)별 하늘 — 왼쪽(진한 색)에 흰 글자가 올라가도 읽히게 고른다 */
function skyAt(hour: number): string {
  if (hour < 5) return '#0b1030'
  if (hour < 7) return '#3b2a6b'
  if (hour < 9) return '#e0796b'
  if (hour < 11) return '#2f8fd8'
  if (hour < 16) return '#1d6fe0'
  if (hour < 18) return '#3f64d8'
  if (hour < 20) return '#c2417f'
  if (hour < 22) return '#5b2a8c'
  return '#141a46'
}
function heroBackground(hour: number): string {
  const [a, b, c] = hour < 7 || hour >= 22
    ? ['#060a22', '#151b4d', '#3b2f8f']
    : hour < 11
      ? ['#0c3a66', '#1f74c4', '#f2a35e']
      : hour < 17
        ? ['#0f2f7a', '#1f63e0', '#38b6f0']
        : ['#2a1157', '#8a2b8f', '#f0715a']
  return `radial-gradient(120% 140% at 100% 0%, ${c}cc 0%, transparent 55%), linear-gradient(135deg, ${a} 0%, ${b} 60%, ${c} 140%)`
}

export function LiveHero(p: HeroProps) {
  const span = Math.max(60, p.to - p.from)
  const pos = (minute: number) => Math.min(100, Math.max(0, ((minute - p.from) / span) * 100))
  const counts = (Object.keys(TONE) as HeroTone[]).map((t) => ({ tone: t, n: p.posts.filter((x) => x.tone === t).length }))
  const published = counts.find((c) => c.tone === 'done')!.n
  const total = Math.max(p.target ?? 0, p.posts.length)
  const ring = total ? [...counts.filter((c) => c.n), ...(total > p.posts.length ? [{ tone: 'todo' as const, n: total - p.posts.length }] : [])] : [{ tone: 'todo' as const, n: 1 }]
  const headTone = p.headline.tone === 'off' ? 'rgba(255,255,255,0.5)' : p.headline.tone === 'reply' ? REPLY : TONE[p.headline.tone].color
  const live = p.headline.tone !== 'off'

  // 띠 배경: 각 시각의 하늘색을 그 위치에 둔다
  const stops: string[] = []
  for (let m = Math.floor(p.from / 60) * 60; m <= p.to; m += 60) stops.push(`${skyAt(Math.min(23, m / 60))} ${pos(m)}%`)
  const ticks: number[] = []
  for (let m = Math.ceil(p.from / 120) * 120; m <= p.to; m += 120) ticks.push(m)

  return (
    <MotionConfig reducedMotion="user">
      <section className="relative overflow-hidden rounded-[20px] p-4 text-white shadow-[0_18px_40px_-18px_rgba(15,23,42,0.6)] sm:p-5"
        style={{ background: heroBackground(p.hour) }} aria-label="오늘 진행 현황">
        {/* 별·빛 알갱이 — 분위기만, 정보 없음 */}
        <span aria-hidden className="pointer-events-none absolute inset-0 opacity-40"
          style={{ backgroundImage: 'radial-gradient(1.5px 1.5px at 20% 30%, #fff8 50%, transparent 51%), radial-gradient(1px 1px at 70% 15%, #fff9 50%, transparent 51%), radial-gradient(1px 1px at 45% 70%, #fff6 50%, transparent 51%), radial-gradient(1.5px 1.5px at 85% 60%, #fff7 50%, transparent 51%)' }} />

        <div className="relative flex flex-wrap items-start gap-3">
          <span className="relative mt-2 flex h-3.5 w-3.5 shrink-0">
            {live ? <motion.span className="absolute inline-flex h-full w-full rounded-full" style={{ background: headTone }}
              animate={{ scale: [1, 2.4], opacity: [0.7, 0] }} transition={{ duration: 1.6, repeat: Infinity, ease: 'easeOut' }} /> : null}
            <span className="relative inline-flex h-3.5 w-3.5 rounded-full ring-2 ring-white/40" style={{ background: headTone }} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[22px] leading-snug font-bold tracking-tight sm:text-[26px]">{p.headline.text}</p>
            {p.headline.sub ? <p className="mt-0.5 text-[15px] text-white/80">{p.headline.sub}</p> : null}
          </div>
          <div className="order-first flex w-full flex-wrap items-center gap-2 sm:order-none sm:w-auto">
            <Switch on={p.automation.posts} label="게시글" />
            <Switch on={p.automation.replies} label="댓글" />
          </div>
        </div>

        <div className="relative mt-4 grid gap-3 md:grid-cols-[auto_1fr] md:items-center">
          <div className="flex items-center gap-4">
            <div className="relative h-[132px] w-[132px] shrink-0" role="img" aria-label={`오늘 올림 ${published}/${p.target ?? '?'}`}>
              <PieChart width={132} height={132}>
                <Pie data={ring} dataKey="n" innerRadius={48} outerRadius={64} startAngle={90} endAngle={-270}
                  paddingAngle={ring.length > 1 ? 4 : 0} cornerRadius={6} stroke="none" isAnimationActive animationDuration={900}>
                  {ring.map((r, i) => <Cell key={i} fill={r.tone === 'todo' ? 'rgba(255,255,255,0.22)' : TONE[r.tone].color} />)}
                </Pie>
              </PieChart>
              <span className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="tnum font-mono text-[34px] leading-none font-bold">
                  <NumberFlow value={published} /><span className="text-[20px] text-white/60">/{p.target ?? (p.planned ? '?' : '–')}</span>
                </span>
                <span className="mt-1 text-[13px] text-white/75">오늘 올림</span>
              </span>
            </div>
            <div className="flex flex-col gap-1 text-[15px] md:hidden lg:flex">
              <span className="text-white/75">{p.target === null ? (p.planned ? '오늘 목표 미정' : '아직 계획 전') : `오늘 목표 ${p.target}개`}</span>
              {p.coupangCount ? <span className="inline-flex items-center gap-1.5"><ShoppingBag size={15} style={{ color: COUPANG }} aria-hidden />쿠팡 {p.coupangCount}개 포함</span> : null}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Stat icon={Hourglass} color={TONE.wait.color} label="승인 대기 글" value={p.waitingPosts} href="/queue" alert={p.waitingPosts > 0} />
            <Stat icon={MessageCircle} color={TONE.wait.color} label="승인 대기 답글" value={p.waitingReplies} href="/reply-queue" alert={p.waitingReplies > 0} />
            <Stat icon={MessageCircleReply} color={REPLY} label="오늘 단 답글" value={p.replies.length} href="/my-replies" />
            <Stat icon={Radar} color={REPLY} label="다음 댓글 확인" text={p.nextReplyCheck.time} sub={p.nextReplyCheck.sub} />
          </div>
        </div>

        {p.coupangPending.length ? (
          <div className="relative mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-2xl border border-amber-300/60 bg-amber-400/20 px-3.5 py-2.5 text-[15px] backdrop-blur-sm">
            <ShoppingBag size={18} aria-hidden className="text-amber-200" />
            <b>쿠팡글 {p.coupangPending.length}개가 승인을 기다립니다</b>
            <span className="flex flex-wrap gap-1.5">
              {p.coupangPending.slice(0, 4).map((c) => (
                <Link key={c.id} href={`/queue?post=${c.id}#post-${c.id}`}
                  className="rounded-full bg-white/90 px-2.5 py-0.5 text-[14px] font-semibold text-amber-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-white">{c.label}</Link>
              ))}
            </span>
          </div>
        ) : null}

        {p.doneNote ? <p className="relative mt-3 rounded-2xl bg-white/12 px-3.5 py-2.5 text-[15px] backdrop-blur-sm">{p.doneNote}</p> : null}

        {/* 하루 띠 */}
        <div className="relative mt-5">
          <div className="relative h-[76px] rounded-2xl ring-1 sm:h-[100px] ring-white/25" style={{ background: `linear-gradient(90deg, ${stops.join(', ')})` }}>
            <span aria-hidden className="absolute inset-y-0 left-0 rounded-l-2xl bg-black/30" style={{ width: `${pos(p.nowMinute)}%` }} />
            {ticks.map((m) => <span key={m} aria-hidden className="absolute inset-y-2 w-px bg-white/15" style={{ left: `${pos(m)}%` }} />)}
            <NowLine left={pos(p.nowMinute)} label={p.nowLabel} />
            {p.posts.map((x, i) => <Marker key={x.id} post={x} left={pos(x.minute)} index={i} />)}
          </div>

          <div className="relative mt-2 h-8 rounded-full bg-white/10 ring-1 ring-white/15">
            <span className="absolute top-1/2 left-3 -translate-y-1/2 text-[13px] text-white/60">댓글</span>
            {p.replies.map((r) => (
              <motion.span key={r.id} title={`${r.time} 답글 · ${r.reply}`} initial={{ scale: 0 }} animate={{ scale: 1 }}
                className="absolute top-1/2 -mt-[7px] -ml-[7px] h-3.5 w-3.5 rounded-full ring-2 ring-white/70"
                style={{ left: `${pos(r.minute)}%`, background: REPLY, boxShadow: `0 0 10px ${REPLY}` }} />
            ))}
            {p.automation.replies && p.nextReplyCheck.minute !== null ? (
              <span title={`다음 댓글 확인 ${p.nextReplyCheck.time}`} className="absolute top-1/2 -mt-[7px] -ml-[7px] h-3.5 w-3.5 rotate-45 border-2 bg-transparent"
                style={{ left: `${pos(p.nextReplyCheck.minute)}%`, borderColor: REPLY }} />
            ) : null}
            <span aria-hidden className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white" style={{ left: `${pos(p.nowMinute)}%` }} />
          </div>

          <div className="relative mt-1.5 h-5">
            {ticks.map((m) => (
              <span key={m} className={`tnum absolute font-mono text-[14px] text-white/75 ${m % 240 ? 'max-sm:hidden ' : ''}${pos(m) < 3 ? '' : pos(m) > 97 ? '-translate-x-full' : '-translate-x-1/2'}`} style={{ left: `${pos(m)}%` }}>
                {String(m / 60).padStart(2, '0')}시
              </span>
            ))}
          </div>
        </div>

        <ul className="relative mt-3 flex flex-wrap gap-2 text-[14px]">
          {(['done', 'active', 'ready', 'wait', 'todo'] as const).map((t) => {
            const Icon = TONE[t].icon
            return (
              <li key={t} className="inline-flex items-center gap-1.5 rounded-full bg-white/12 py-1 pr-3 pl-1 backdrop-blur-sm">
                <span className={`flex h-6 w-6 items-center justify-center rounded-full ${t === 'todo' ? 'border-2 border-dashed' : ''}`}
                  style={t === 'todo' ? { borderColor: TONE[t].color } : { background: TONE[t].color }}>
                  <Icon size={13} aria-hidden className={t === 'todo' ? 'text-white' : 'text-slate-900'} />
                </span>
                {TONE[t].name}
              </li>
            )
          })}
          <li className="inline-flex items-center gap-1.5 rounded-full bg-white/12 py-1 pr-3 pl-1 backdrop-blur-sm">
            <span className="flex h-6 w-6 items-center justify-center rounded-full" style={{ background: COUPANG }}><ShoppingBag size={13} aria-hidden /></span>쿠팡글
          </li>
          <li className="inline-flex items-center gap-1.5 rounded-full bg-white/12 py-1 pr-3 pl-2 backdrop-blur-sm">
            <span className="h-3.5 w-3.5 rounded-full ring-2 ring-white/70" style={{ background: REPLY }} />단 답글
          </li>
          <li className="inline-flex items-center gap-1.5 rounded-full bg-white/12 py-1 pr-3 pl-2 backdrop-blur-sm">
            <span className="h-3 w-3 rotate-45 border-2" style={{ borderColor: REPLY }} />다음 댓글 확인
          </li>
        </ul>
      </section>
    </MotionConfig>
  )
}

function Switch({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[14px] font-semibold ${on ? 'bg-emerald-400/90 text-emerald-950' : 'bg-white/15 text-white/70'}`}>
      <span className={`h-2 w-2 rounded-full ${on ? 'bg-emerald-950' : 'bg-white/50'}`} />
      {label} {on ? '켜짐' : '꺼짐'}
    </span>
  )
}

function Stat({ icon: Icon, color, label, value, text, sub, href, alert }: {
  icon: LucideIcon; color: string; label: string; value?: number; text?: string; sub?: string; href?: string; alert?: boolean
}) {
  const body = (
    <div className={`flex h-full items-center gap-3 rounded-2xl px-3 py-2.5 ring-1 backdrop-blur-md transition ${alert ? 'bg-amber-300/25 ring-amber-200/70' : 'bg-white/12 ring-white/20'} ${href ? 'hover:bg-white/20' : ''}`}>
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ background: color }}>
        <Icon size={20} aria-hidden className="text-slate-900" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-[14px] text-white/80">{label}</span>
        <span className="tnum font-mono text-[26px] leading-tight font-bold">{value !== undefined ? <NumberFlow value={value} /> : text}</span>
        {sub ? <span className="line-clamp-2 text-[13px] leading-tight text-white/65">{sub}</span> : null}
      </span>
    </div>
  )
  return href ? <Link href={href} className="block rounded-2xl focus-visible:outline-2 focus-visible:outline-white">{body}</Link> : body
}

function Marker({ post, left, index }: { post: HeroPost; left: number; index: number }) {
  const tone = TONE[post.tone]
  const Icon = tone.icon
  const todo = post.tone === 'todo'
  return (
    <motion.div className="absolute top-[26px] flex -translate-x-1/2 sm:top-[28px] flex-col items-center gap-1" style={{ left: `${left}%` }}
      initial={{ opacity: 0, y: 8, scale: 0.6 }} animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ delay: 0.15 + index * 0.08, type: 'spring', stiffness: 380, damping: 22 }}>
      <Link href={post.href} title={`${post.time} ${post.coupang ? '쿠팡글' : post.series ? '스하리 프로젝트' : '일반글'} #${post.id} · ${post.label}`}
        className={`relative flex h-8 w-8 items-center sm:h-10 sm:w-10 justify-center rounded-full shadow-[0_6px_16px_-4px_rgba(0,0,0,0.5)] transition hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white ${todo ? 'border-2 border-dashed bg-white/10 backdrop-blur-sm' : 'ring-[3px] ring-white/85'}`}
        style={todo ? { borderColor: tone.color } : { background: tone.color }}>
        {post.tone === 'active' ? (
          <motion.span aria-hidden className="absolute inset-0 rounded-full" style={{ background: tone.color }}
            animate={{ scale: [1, 1.7], opacity: [0.6, 0] }} transition={{ duration: 1.4, repeat: Infinity }} />
        ) : null}
        <Icon size={18} aria-hidden className={`relative ${todo ? 'text-white' : 'text-slate-900'}`} />
        {post.coupang || post.series ? (
          <span className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full ring-2 ring-white"
            style={{ background: post.coupang ? COUPANG : '#f472b6' }}>
            {post.coupang ? <ShoppingBag size={11} aria-hidden /> : <Sparkles size={11} aria-hidden />}
          </span>
        ) : null}
        <span className="sr-only">{post.label}</span>
      </Link>
      <span className="tnum rounded-full bg-black/35 px-1.5 font-mono text-[13px] font-semibold leading-5 max-sm:hidden">{post.time}</span>
    </motion.div>
  )
}

function NowLine({ left, label }: { left: number; label: string }) {
  return (
    <motion.span aria-hidden className="absolute top-1.5 bottom-0 flex -translate-x-1/2 flex-col items-center"
      initial={false} animate={{ left: `${left}%` }} transition={{ type: 'spring', stiffness: 120, damping: 20 }}>
      <span className="tnum rounded-full bg-white px-2 font-mono text-[12px] leading-5 font-bold text-slate-900 shadow">지금<span className="max-sm:hidden"> {label}</span></span>
      <span className="w-0.5 flex-1 bg-white shadow-[0_0_12px_2px_rgba(255,255,255,0.8)]" />
    </motion.span>
  )
}
