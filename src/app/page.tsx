import { Suspense } from 'react'
import Link from 'next/link'
import { AlertTriangle, Ban, KeyRound, Settings as SettingsIcon } from 'lucide-react'
import { Alert, LinkButton, PageHeader, Stat } from '@/components/ui'
import { QuotaCard } from '@/components/quota-card'
import { countByStatus } from '@/lib/services/queue'
import { automationRunning } from '@/lib/scheduler'
import { scheduleOverview } from '@/lib/services/schedule-overview'
import { AutoRefresh } from './schedule/auto-refresh'
import { LiveStatus } from './schedule/live-status'
import { tokenStatus } from '@/lib/services/token-status'
import { getSettings } from '@/lib/settings'
import { getPersona } from '@/lib/services/persona'
import { integrationReadiness, isMockMode } from '@/lib/env'
import { timeAgo } from '@/lib/time'
import { getDb } from '@/lib/db'
import { apiBlockedAt, apiPause } from '@/lib/api-block'
import { ACCESS_BLOCKED_INFO } from '@/lib/services/threads-error'

export const dynamic = 'force-dynamic'

export default function HomePage() {
  const settings = getSettings()
  const token = tokenStatus(settings)
  const persona = getPersona()
  const counts = countByStatus()
  const ready = integrationReadiness()
  const blockedAt = isMockMode() ? null : apiBlockedAt()
  const pause = isMockMode() ? null : apiPause()

  const followers = getDb()
    .prepare(
      'SELECT followers_count, taken_at FROM metrics_snapshots ORDER BY taken_at DESC LIMIT 1',
    )
    .get() as { followers_count: number | null; taken_at: string } | undefined

  const setupNeeded = [
    !token.hasToken && 'Threads 액세스 토큰',
    !ready.metaApp && 'Meta 앱 정보',
    !ready.anthropic && 'Claude 키 (Bedrock 또는 Anthropic)',
    !ready.r2 && 'Cloudflare R2 자격증명',
  ].filter(Boolean) as string[]

  return (
    <>
      <PageHeader
        title="홈"
        description={`페르소나 ${persona.name} · ${settings.auto_publish ? '자동 게시 모드' : '승인 모드'}`}
        action={
          <LinkButton href="/settings" icon={SettingsIcon}>
            설정
          </LinkButton>
        }
      />

      <AutoRefresh seconds={20} />
      <div className="flex flex-col gap-3">
        {blockedAt ? (
          <Alert tone="danger" icon={Ban} title="Meta 가 API 접근을 차단했습니다">
            <p>{ACCESS_BLOCKED_INFO.summary}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {timeAgo(blockedAt)}부터 관측됨 · 자동 요청을 중단했습니다. Meta 쪽 문제를 해결한 뒤
              설정의 &lsquo;계정 정보 새로고침&rsquo;으로 연결과 권한을 다시 확인하세요.
            </p>
            <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-4 text-xs">
              {ACCESS_BLOCKED_INFO.actions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ol>
          </Alert>
        ) : null}

        {pause && (!blockedAt || pause.reason !== 'access') ? (
          <Alert tone="warn" title="API 요청 중단 상태">{pause.message}</Alert>
        ) : null}

        {token.severity === 'critical' || token.severity === 'warn' ? (
          <Alert
            tone={token.severity === 'critical' ? 'danger' : 'warn'}
            icon={token.severity === 'critical' ? AlertTriangle : KeyRound}
            title="토큰 확인 필요"
          >
            <p>{token.message}</p>
            <Link href="/settings" className="mt-1 inline-block underline">
              설정에서 토큰 관리
            </Link>
          </Alert>
        ) : null}

        {setupNeeded.length > 0 ? (
          <Alert tone="info" icon={SettingsIcon} title="초기 설정이 남아 있습니다">
            <p>{setupNeeded.join(' · ')} 이(가) 아직 준비되지 않았습니다.</p>
            <p className="mt-1 text-xs text-muted-foreground">
              <code className="font-mono">docs/SETUP_META.md</code> 와{' '}
              <code className="font-mono">docs/SETUP_R2.md</code> 를 따라 진행하세요.
            </p>
          </Alert>
        ) : null}

        {/* 오늘 무엇이 어떻게 돌고 있는지 — 스케줄링 관리의 진행 현황과 같은 것 (2026-11-09: 홈과 겹치던 타임라인·최근 활동을 합쳤다) */}
        <LiveStatus o={scheduleOverview()} automation={automationRunning()} startHour={settings.active_hours_start} endHour={settings.active_hours_end} />

        <section className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)]">
          <Stat
            label="팔로워"
            value={followers?.followers_count ?? '—'}
            sub={followers ? `${timeAgo(followers.taken_at)} 수집` : '아직 수집된 지표 없음'}
          />
          <Stat
            label="실패"
            value={counts.failed}
            tone={counts.failed > 0 ? 'danger' : 'default'}
            sub={counts.failed > 0 ? '게시 기록에서 원인 확인' : '오류 없음'}
          />
          <Suspense fallback={null}>
            <QuotaCard />
          </Suspense>
        </section>
      </div>
    </>
  )
}

