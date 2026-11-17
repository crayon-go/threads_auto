import Link from 'next/link'
import { CloudSun, ShoppingBag } from 'lucide-react'
import { Card, CardTitle, PageHeader } from '@/components/ui'
import { PICK_RULES } from '@/lib/coupang/picker'
import { seasonalNotes } from '@/lib/coupang/season'
import { firstPickShare, peakWindows } from '@/lib/coupang/timing'
import { seoulWeather } from '@/lib/coupang/weather'
import { automationRunning, isSchedulerRunning, schedulerStatus } from '@/lib/scheduler'
import { isWeekend } from '@/lib/scheduler/planner'
import { scheduleEditVersion } from '@/lib/services/edit-versions'
import { getSettings, publicSettings } from '@/lib/settings'
import { seoulDateKey } from '@/lib/time'
import { ScheduleForm } from '../settings/schedule-form'
import { JobsCard } from './jobs-card'
import { AutoRefresh } from './auto-refresh'
import { LiveStatus, dayLabel } from './live-status'
import { DayPicker } from './day-picker'
import { scheduleOverview } from '@/lib/services/schedule-overview'

export const dynamic = 'force-dynamic'

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`

/**
 * 쿠팡글을 언제·무엇을 올리는지. 숫자 설정(비율 등)은 아래 입력칸에 있고, 여기는 정해진 규칙과 오늘 보는 것만.
 * (2026-11-12: 일반글·댓글 요약 카드는 아래 입력칸과 같은 내용이라 없앴다)
 */
async function CoupangPlan({ weekend, startHour, endHour, on }: { weekend: boolean; startHour: number; endHour: number; on: boolean }) {
  const windows = peakWindows(weekend)
  const share = firstPickShare(windows)
  const weather = await seoulWeather()
  const notes = seasonalNotes(seoulDateKey())
  const from = startHour * 60
  const span = Math.max(60, endHour * 60 - from)
  const pos = (m: number) => Math.min(100, Math.max(0, ((m - from) / span) * 100))
  const ticks: number[] = []
  for (let m = Math.ceil(from / 180) * 180; m <= endHour * 60; m += 180) ticks.push(m)

  return (
    <Card as="section">
      <CardTitle size="lg" icon={ShoppingBag} action={<Link href="/coupang" className="text-xs font-normal text-primary underline">쿠팡 파트너스</Link>}>
        쿠팡글은 언제·무엇을
      </CardTitle>
      {!on ? <p className="text-[15px] text-muted-foreground">쿠팡글 비율이 꺼져 있습니다.</p> : (
        <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
          <div>
            <p className="mb-2 text-[15px] font-semibold">{weekend ? '주말' : '평일'} 시간대 <span className="font-normal text-muted-foreground">· 하루 첫 쿠팡글이 갈 확률</span></p>
            <div className="relative h-14 rounded-[var(--radius-md)] bg-muted">
              {windows.map((w, i) => (
                <span key={w.start} title={w.label}
                  className="absolute inset-y-1.5 flex items-center justify-center rounded-md text-[14px] font-bold"
                  style={{ left: `${pos(w.start)}%`, width: `${pos(w.end) - pos(w.start)}%`,
                    background: `color-mix(in srgb, #ea580c ${Math.round(25 + share[i] * 180)}%, white)`, color: share[i] >= 0.25 ? '#fff' : '#7c2d12' }}>
                  {Math.round(share[i] * 100)}%
                </span>
              ))}
            </div>
            <div className="relative mt-1 h-5">
              {ticks.map((m) => <span key={m} className="tnum absolute -translate-x-1/2 font-mono text-[13px] text-muted-foreground" style={{ left: `${pos(m)}%` }}>{String(m / 60).padStart(2, '0')}시</span>)}
            </div>
            <ul className="mt-2 grid gap-x-4 gap-y-1 text-[14px] sm:grid-cols-2">
              {windows.map((w, i) => (
                <li key={w.start} className="flex items-baseline gap-2">
                  <span className="tnum w-[92px] shrink-0 font-mono font-semibold">{hhmm(w.start)}~{hhmm(w.end)}</span>
                  <span className="min-w-0 text-muted-foreground">{w.label.split(' — ')[0]} <b className="tnum text-foreground">{Math.round(share[i] * 100)}%</b></span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex flex-col gap-3 text-[15px]">
            <div>
              <p className="mb-1 font-semibold">고르는 상품</p>
              <p className="text-muted-foreground">
                쿠팡 베스트와 날씨·시기에 맞춘 검색 결과 중 평점 {PICK_RULES.minRating} 이상,{' '}
                {PICK_RULES.minPrice.toLocaleString('ko-KR')}~{PICK_RULES.maxPrice.toLocaleString('ko-KR')}원에서 많이 팔린 것
              </p>
            </div>
            <div>
              <p className="mb-1 flex items-center gap-1.5 font-semibold"><CloudSun size={15} aria-hidden className="text-primary" />오늘 보는 것</p>
              <ul className="flex flex-wrap gap-1.5">
                <li className="rounded-full bg-sky-50 px-2.5 py-0.5 text-[14px] text-sky-900 ring-1 ring-sky-200">{weather ?? '날씨를 받지 못함 — 날씨 없이 고릅니다'}</li>
                {notes.map((n) => <li key={n} className="rounded-full bg-muted px-2.5 py-0.5 text-[14px]">{n}</li>)}
              </ul>
            </div>
          </div>
        </div>
      )}
    </Card>
  )
}

export default async function SchedulePage({ searchParams }: { searchParams: Promise<{ date?: string | string[] }> }) {
  const query = await searchParams
  const settings = getSettings()
  const today = seoulDateKey()
  // 오늘 이후·잘못된 날짜는 오늘로
  const dayKey = typeof query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.date) && query.date < today ? query.date : today
  const schedulerOn = isSchedulerRunning()
  const weekend = isWeekend(seoulDateKey())

  return (
    <>
      <PageHeader title="스케줄링 관리" action={<DayPicker dayKey={dayKey} today={today} label={dayLabel(dayKey)} />} />
      <AutoRefresh seconds={20} />
      <div className="flex flex-col gap-3">
        <LiveStatus o={scheduleOverview(new Date(), { dayKey })} automation={automationRunning()}
          switches={{ posts: settings.scheduler_enabled, replies: settings.reply_scheduler_enabled }}
          startHour={settings.active_hours_start} endHour={settings.active_hours_end} />

        <CoupangPlan weekend={weekend} startHour={settings.active_hours_start} endHour={settings.active_hours_end} on={settings.coupang_every_days > 0} />

        {/* 시크릿을 뺀 뷰를 넘긴다 — props 는 HTML 에 평문 직렬화되므로 settings 원본은 금지 */}
        <ScheduleForm settings={publicSettings(settings)} version={scheduleEditVersion(settings)} />

        <JobsCard jobs={schedulerStatus()} schedulerOn={schedulerOn} replyIntervalMin={settings.reply_check_interval_min} />
      </div>
    </>
  )
}
