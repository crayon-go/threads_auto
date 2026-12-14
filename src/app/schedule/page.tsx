import Link from 'next/link'
import { ShoppingBag } from 'lucide-react'
import { Card, CardTitle, PageHeader } from '@/components/ui'
import { ANGLE_LABELS, ANGLE_SHARE, COUPANG_ANGLES, PICK_RULES } from '@/lib/coupang/picker'
import { automationRunning, isSchedulerRunning, schedulerStatus } from '@/lib/scheduler'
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

/**
 * 쿠팡글을 언제·무엇을 올리는지. 숫자 설정(개수 등)은 아래 입력칸에 있고, 여기는 정해진 규칙만.
 * 2026-12-14: 시간대별 확률·날씨·시기를 뺐다 — 07~24시에 고르게, 개편 때 정한 방향 몫대로
 */
function CoupangPlan({ startHour, endHour, on }: { startHour: number; endHour: number; on: boolean }) {
  const total = Object.values(ANGLE_SHARE).reduce((a, b) => a + b, 0)
  return (
    <Card as="section">
      <CardTitle size="lg" icon={ShoppingBag} action={<Link href="/coupang" className="text-xs font-normal text-primary underline">쿠팡 파트너스</Link>}>
        쿠팡글은 언제·무엇을
      </CardTitle>
      {!on ? <p className="text-[15px] text-muted-foreground">쿠팡글이 꺼져 있습니다.</p> : (
        <div className="grid gap-4 text-[15px] md:grid-cols-[2fr_3fr]">
          <div>
            <p className="mb-1 font-semibold">시간</p>
            <p className="text-muted-foreground">
              <span className="tnum font-mono font-semibold text-foreground">{String(startHour).padStart(2, '0')}:00~{String(endHour).padStart(2, '0')}:00</span> 일상글 사이에 고르게
            </p>
          </div>
          <div>
            <p className="mb-1 font-semibold">고르는 상품 <span className="font-normal text-muted-foreground">· {total}개 중</span></p>
            <ul className="flex flex-wrap gap-1.5">
              {COUPANG_ANGLES.map((a) => (
                <li key={a} className="rounded-full bg-muted px-2.5 py-0.5 text-[14px]">
                  {ANGLE_LABELS[a]} <b className="tnum">{ANGLE_SHARE[a]}</b>
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-muted-foreground">
              많이 팔리는 것 · 평점 {PICK_RULES.minRating} 이상 · {PICK_RULES.minPrice.toLocaleString('ko-KR')}~{PICK_RULES.maxPrice.toLocaleString('ko-KR')}원 · 의류·생활용품 제외
            </p>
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

  return (
    <>
      <PageHeader title="스케줄링 관리" action={<DayPicker dayKey={dayKey} today={today} label={dayLabel(dayKey)} />} />
      <AutoRefresh seconds={20} />
      <div className="flex flex-col gap-3">
        <LiveStatus o={scheduleOverview(new Date(), { dayKey })} automation={automationRunning()}
          switches={{ posts: settings.scheduler_enabled, replies: settings.reply_scheduler_enabled }}
          startHour={settings.active_hours_start} endHour={settings.active_hours_end} />

        <CoupangPlan startHour={settings.active_hours_start} endHour={settings.active_hours_end} on={settings.coupang_every_days > 0} />

        {/* 시크릿을 뺀 뷰를 넘긴다 — props 는 HTML 에 평문 직렬화되므로 settings 원본은 금지 */}
        <ScheduleForm settings={publicSettings(settings)} version={scheduleEditVersion(settings)} />

        <JobsCard jobs={schedulerStatus()} schedulerOn={schedulerOn} replyIntervalMin={settings.reply_check_interval_min} />
      </div>
    </>
  )
}
