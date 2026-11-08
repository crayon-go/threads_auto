import Link from 'next/link'
import { CalendarDays, CloudSun, FileText, MessageCircle, ShoppingBag, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Badge, Card, CardTitle, PageHeader, StatusBadge } from '@/components/ui'
import { coupangInfoFor } from '@/lib/coupang/posts'
import { PICK_RULES } from '@/lib/coupang/picker'
import { seasonalNotes } from '@/lib/coupang/season'
import { peakLabel, peakWindows } from '@/lib/coupang/timing'
import { seoulWeather } from '@/lib/coupang/weather'
import { isSchedulerRunning, schedulerStatus } from '@/lib/scheduler'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { isWeekend } from '@/lib/scheduler/planner'
import { scheduleEditVersion } from '@/lib/services/edit-versions'
import { todaysSchedule } from '@/lib/services/queue'
import { getSettings, publicSettings } from '@/lib/settings'
import { parseDbTime, seoulDateKey, seoulParts, seoulToUtc, toIso } from '@/lib/time'
import { OperationPanel } from '../settings/operation-panel'
import { ScheduleForm } from '../settings/schedule-form'
import { JobsCard } from './jobs-card'

export const dynamic = 'force-dynamic'

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`

function StrategyCard({ icon, title, href, children }: { icon: LucideIcon; title: string; href: string; children: ReactNode }) {
  return (
    <Card as="section" className="flex flex-col">
      <CardTitle icon={icon} action={<Link href={href} className="text-xs font-normal text-primary underline">바로 가기</Link>}>{title}</CardTitle>
      <ul className="flex flex-col gap-1 text-[15px]">{children}</ul>
    </Card>
  )
}

const Rule = ({ label, children }: { label: string; children: ReactNode }) => (
  <li className="flex gap-2"><span className="w-[84px] shrink-0 text-xs leading-6 text-muted-foreground">{label}</span><span className="min-w-0">{children}</span></li>
)

export default async function SchedulePage() {
  const settings = getSettings()
  const schedulerOn = isSchedulerRunning()
  const dayKey = seoulDateKey()
  const weekend = isWeekend(dayKey)
  const today = todaysSchedule(toIso(seoulToUtc(dayKey, 0, 0)), toIso(seoulToUtc(dayKey, 24, 0))).filter((p) => p.type === 'post' && p.status !== 'rejected')
  const coupang = coupangInfoFor(today.filter((p) => p.kind === 'coupang').map((p) => p.id))
  const planned = settings.last_planned_date === dayKey
  const weather = await seoulWeather()
  const notes = seasonalNotes(dayKey)
  const coupangPerDay = Math.min(settings.coupang_posts_per_day, settings.posts_per_day_max)

  return (
    <>
      <PageHeader title="스케줄링 관리" />
      <div className="flex flex-col gap-3">
        <OperationPanel schedulerOn={schedulerOn} />

        <Card as="section">
          <CardTitle icon={CalendarDays} action={<span className="text-xs text-muted-foreground">{dayKey} {weekend ? '주말' : '평일'}</span>}>오늘 계획</CardTitle>
          {today.length === 0 ? (
            <p className="text-[15px] text-muted-foreground">{planned ? '오늘 올릴 글이 없습니다.' : '아직 오늘 계획이 없습니다. 스케줄러가 켜지면 세웁니다.'}</p>
          ) : (
            <ol className="flex flex-col">
              {today.map((p) => {
                const at = p.published_at ?? p.scheduled_at
                const local = at ? seoulParts(parseDbTime(at) ?? new Date(at)) : null
                const minute = local ? local.hour * 60 + local.minute : null
                const isCoupang = p.kind === 'coupang'
                const info = coupang.get(p.id)
                return (
                  <li key={p.id} className="flex items-start gap-3 border-b border-border py-2 last:border-b-0">
                    <span className="tnum w-12 shrink-0 font-mono text-[15px] font-semibold">{minute !== null ? hhmm(minute) : '—'}</span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-1.5">
                        {isCoupang ? <Badge tone="warn" icon={ShoppingBag}>쿠팡</Badge> : <Badge icon={FileText}>일반</Badge>}
                        <StatusBadge status={p.status} />
                        {isCoupang && minute !== null && peakLabel(minute, weekend) ? (
                          <span className="text-xs text-muted-foreground">{peakLabel(minute, weekend)}</span>
                        ) : null}
                      </span>
                      <span className="line-clamp-1 text-[15px] text-muted-foreground">
                        {p.text ? (info?.title ? `${info.title} · ` : '') + p.text.split('\n')[0] : `예정 ${GENERATION_WINDOW.leadMinutes}분 전에 ${isCoupang ? '상품을 고르고 ' : ''}글을 씁니다`}
                      </span>
                    </span>
                    <Link href={p.status === 'published' ? `/posts?post=${p.id}#post-${p.id}` : `/queue?post=${p.id}#post-${p.id}`} className="shrink-0 text-xs text-primary underline">
                      #{p.id}
                    </Link>
                  </li>
                )
              })}
            </ol>
          )}
        </Card>

        <div className="grid gap-3 lg:grid-cols-3">
          <StrategyCard icon={FileText} title="일반글" href="/queue">
            <Rule label="하루">{settings.posts_per_day_min}~{settings.posts_per_day_max}개 (쿠팡글 포함)</Rule>
            <Rule label="시간대">{hhmm(settings.active_hours_start * 60)}~{hhmm(settings.active_hours_end * 60)}, 글 간격 {settings.min_gap_minutes}분 이상</Rule>
            <Rule label="구성">질문글 {Math.round(settings.question_post_ratio * 100)}% · 사진 {Math.round(settings.media_post_ratio * 100)}%</Rule>
            <Rule label="승인">{settings.auto_publish ? '자동 게시' : '승인 큐에서 승인해야 올라감'}</Rule>
          </StrategyCard>

          <StrategyCard icon={ShoppingBag} title="쿠팡 파트너스" href="/coupang">
            <Rule label="하루">{coupangPerDay ? `${coupangPerDay}개` : '꺼짐'}</Rule>
            <Rule label="시간대">
              <span className="flex flex-col">
                {peakWindows(weekend).map((w) => (
                  <span key={w.start} className="flex flex-col pb-1">
                    <span className="tnum font-mono text-[15px]">{hhmm(w.start)}~{hhmm(w.end)}</span>
                    <span className="text-xs text-muted-foreground">{w.label.split(' — ')[1] ?? w.label}</span>
                  </span>
                ))}
              </span>
            </Rule>
            <Rule label="상품">날씨·시기·올라갈 시간대에 맞춰 AI 가 검색어를 고르고, 리뷰 {PICK_RULES.minRatingCount}개·평점 {PICK_RULES.minRating} 이상, {PICK_RULES.minPrice.toLocaleString('ko-KR')}~{PICK_RULES.maxPrice.toLocaleString('ko-KR')}원 중 많이 팔린 것</Rule>
            <Rule label="승인">승인 큐에서 승인 → 올라가면 대가성 문구·링크 이어쓰기 자동</Rule>
          </StrategyCard>

          <StrategyCard icon={MessageCircle} title="댓글" href="/replies">
            <Rule label="수집">{settings.reply_check_interval_min}분마다, 게시 {settings.reply_lookback_days}일 안의 글</Rule>
            <Rule label="초안">{settings.reply_auto_draft ? `자동 (한 번에 ${settings.reply_auto_draft_max}개까지)` : '버튼으로만'}</Rule>
            <Rule label="게시">{settings.reply_auto_publish ? `자동, ${settings.reply_gap_min_minutes}~${settings.reply_gap_max_minutes}분 간격` : '답글 승인 큐에서 승인'}</Rule>
          </StrategyCard>
        </div>

        <Card as="section">
          <CardTitle icon={CloudSun}>지금 쿠팡 상품을 고를 때 보는 것</CardTitle>
          <ul className="flex flex-col gap-1 text-[15px]">
            <li>{weather ?? '날씨를 받지 못했습니다 — 날씨 없이 고릅니다'}</li>
            {notes.map((n) => <li key={n} className="text-muted-foreground">{n}</li>)}
          </ul>
        </Card>

        {/* 시크릿을 뺀 뷰를 넘긴다 — props 는 HTML 에 평문 직렬화되므로 settings 원본은 금지 */}
        <ScheduleForm settings={publicSettings(settings)} version={scheduleEditVersion(settings)} />

        <JobsCard jobs={schedulerStatus()} schedulerOn={schedulerOn} replyIntervalMin={settings.reply_check_interval_min} />
      </div>
    </>
  )
}
