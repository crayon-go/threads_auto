import Link from 'next/link'
import { CloudSun, FileText, MessageCircle, ShoppingBag, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Card, CardTitle, PageHeader } from '@/components/ui'
import { PICK_RULES } from '@/lib/coupang/picker'
import { seasonalNotes } from '@/lib/coupang/season'
import { peakWindows } from '@/lib/coupang/timing'
import { seoulWeather } from '@/lib/coupang/weather'
import { automationRunning, isSchedulerRunning, schedulerStatus } from '@/lib/scheduler'
import { isWeekend } from '@/lib/scheduler/planner'
import { scheduleEditVersion } from '@/lib/services/edit-versions'
import { getSettings, publicSettings } from '@/lib/settings'
import { seoulDateKey } from '@/lib/time'
import { shariSeries } from '@/lib/services/shari-series'
import { OperationPanel } from '../settings/operation-panel'
import { ScheduleForm } from '../settings/schedule-form'
import { JobsCard } from './jobs-card'
import { AutoRefresh } from './auto-refresh'
import { LiveStatus } from './live-status'
import { scheduleOverview } from '@/lib/services/schedule-overview'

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
  const automation = automationRunning()
  const dayKey = seoulDateKey()
  const weekend = isWeekend(dayKey)
  const weather = await seoulWeather()
  const notes = seasonalNotes(dayKey)
  const shari = shariSeries()

  return (
    <>
      <PageHeader title="스케줄링 관리" />
      <AutoRefresh seconds={20} />
      <div className="flex flex-col gap-3">
        <LiveStatus o={scheduleOverview()} automation={automation} startHour={settings.active_hours_start} endHour={settings.active_hours_end} />
        <OperationPanel postsOn={settings.scheduler_enabled} repliesOn={settings.reply_scheduler_enabled} />

        <div className="grid gap-3 lg:grid-cols-3">
          <StrategyCard icon={FileText} title="일반글" href="/queue">
            <Rule label="하루">{settings.posts_per_day_min}~{settings.posts_per_day_max}개 (쿠팡글 포함)</Rule>
            <Rule label="시간대">{hhmm(settings.active_hours_start * 60)}~{hhmm(settings.active_hours_end * 60)}, 글 간격 {settings.min_gap_minutes}분 이상</Rule>
            <Rule label="구성">질문글 {Math.round(settings.question_post_ratio * 100)}% · 승무원 소재 {Math.round(settings.crew_post_ratio * 100)}% · 사진 {Math.round(settings.media_post_ratio * 100)}%</Rule>
            <Rule label="학습">반응이 좋았던 내 글 4개를 참고로 보고 씁니다</Rule>
            <Rule label="스하리">{settings.shari_every_days ? `${settings.shari_every_days === 1 ? '매일' : `${settings.shari_every_days}일에 1번`} '${shari.tag}' (팔로워 ${shari.followers ?? '?'}명 → ${shari.target}명)` : '꺼짐'}</Rule>
            <Rule label="승인">{settings.auto_publish ? '자동 게시' : '승인 큐에서 승인해야 올라감'}</Rule>
          </StrategyCard>

          <StrategyCard icon={ShoppingBag} title="쿠팡 파트너스" href="/coupang">
            <Rule label="비율">{settings.coupang_one_in ? `글 ${settings.coupang_one_in}개 중 1개 (최근 7일 합으로 맞춤)` : '꺼짐'}</Rule>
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
            <Rule label="상품">쿠팡 골드박스·패션·로켓프레시 베스트와, 날씨·시기·올라갈 시간대에 맞춰 AI 가 고른 검색어 결과 중 평점 {PICK_RULES.minRating} 이상, {PICK_RULES.minPrice.toLocaleString('ko-KR')}~{PICK_RULES.maxPrice.toLocaleString('ko-KR')}원에서 많이 팔린 것</Rule>
            <Rule label="승인">{settings.auto_publish ? '일반글처럼 자동 게시' : '일반글처럼 승인 큐에서 승인'} → 올라가면 대가성 문구·링크 이어쓰기 자동</Rule>
          </StrategyCard>

          <StrategyCard icon={MessageCircle} title="댓글" href="/replies">
            <Rule label="수집">{settings.reply_check_interval_min}분마다, 게시 {settings.reply_lookback_days}일 안의 글</Rule>
            <Rule label="초안">{settings.reply_auto_draft ? '확인할 때마다 새 댓글 전부, 오래된 순서로' : '버튼으로만'}</Rule>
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
