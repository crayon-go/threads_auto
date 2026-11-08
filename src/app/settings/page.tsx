import Link from 'next/link'
import { Ban, CalendarClock, ChevronRight, Clock, KeyRound, Plug, RefreshCw, XCircle } from 'lucide-react'
import { Alert, Badge, Card, CardTitle, PageHeader } from '@/components/ui'
import { TokenForm } from './token-form'
import type { ActionResult } from './actions'
import { getSettings } from '@/lib/settings'
import { tokenStatus } from '@/lib/services/token-status'
import { tokenAutoRefreshState } from '@/lib/services/token-autorefresh'
import {
  integrationReadiness,
  isMockMode,
  mediaHost,
  optionalEnv,
} from '@/lib/env'
import { formatSeoul, timeAgo } from '@/lib/time'
import { imageEnvNames, isAzureImageConfigured } from '@/lib/clients/azure-image'
import { automationRunning, schedulerStatus } from '@/lib/scheduler'
import { apiBlockedAt, apiPause } from '@/lib/api-block'
import { ACCESS_BLOCKED_INFO } from '@/lib/services/threads-error'

export const dynamic = 'force-dynamic'

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ token_ok?: string; token_error?: string }>
}) {
  const params = await searchParams
  const settings = getSettings()
  const token = tokenStatus(settings)
  const ready = integrationReadiness()
  // 연동 상태는 빠진 것만 보인다. 키 이름은 채워야 할 때만 의미가 있다
  const missing = [
    !ready.anthropic && { label: '글 생성 AI', env: 'AWS_BEARER_TOKEN_BEDROCK' },
    !isAzureImageConfigured() && { label: '사진 변형 AI', env: imageEnvNames().join(', ') },
    !ready.metaApp && { label: 'Threads 앱', env: 'META_APP_ID, META_APP_SECRET' },
    mediaHost() === 'r2' && !ready.r2 && { label: '사진 저장소', env: 'R2_*' },
  ].filter((m): m is { label: string; env: string } => Boolean(m))
  // 이 프로세스에서 실제로 등록됐는지 — 저장된 스위치 값과 다를 수 있다
  // (설정 직후 재시작 전, 또는 등록 실패). 실제 상태를 보여 주는 쪽이 유용하다.
  const jobs = schedulerStatus()
  const automation = automationRunning()
  const blockedAt = apiBlockedAt()
  const pause = isMockMode() ? null : apiPause()
  // 토큰 카드에서 자동 갱신 시점을 함께 보여 준다 — 잡 목록까지 스크롤하지 않아도 되게
  const refresherJob = jobs.find((j) => j.name === 'token-refresher')
  // 스케줄러와 따로 앱이 6시간마다 확인한다 — 스케줄러가 꺼져 있어도 돈다
  const autoRefresh = tokenAutoRefreshState()

  // OAuth 콜백이 쿼리로 넘긴 결과
  const callbackResult: ActionResult | null = params.token_error
    ? { ok: false, message: params.token_error }
    : params.token_ok
      ? { ok: true, message: params.token_ok }
      : null

  return (
    <>
      <PageHeader title="설정" />

      <div className="flex flex-col gap-3">
        {/* 스케줄러 스위치·게시 규칙·자동 작업은 스케줄링 관리로 옮겼다 (2026-11-08) */}
        <Card as="section">
          <Link href="/schedule" className="flex items-center gap-2 text-[15px] font-semibold text-primary">
            <CalendarClock size={16} aria-hidden />
            게시글 자동화 {automation.posts ? '켜짐' : '꺼짐'} · 댓글 자동화 {automation.replies ? '켜짐' : '꺼짐'} — 스위치와 규칙은 스케줄링 관리에서
            <ChevronRight size={16} aria-hidden className="ml-auto" />
          </Link>
        </Card>

        {/* 다 연결돼 있으면 보이지 않는다 — 빠진 것이 있을 때만 무엇을 채워야 하는지 알린다 */}
        {missing.length ? (
          <Alert tone="warn" icon={Plug} title="연결이 빠진 항목이 있습니다">
            <ul className="flex flex-col gap-0.5">
              {missing.map((m) => (
                <li key={m.label}>
                  {m.label} — <code className="font-mono text-xs">.env.local</code> 의 <code className="font-mono text-xs">{m.env}</code>
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}

        <Card as="section">
          <CardTitle icon={KeyRound}>Threads 토큰</CardTitle>
          {pause && pause.reason !== 'access' ? (
            <Alert tone="warn" title="API 요청 중단 상태">{pause.message}</Alert>
          ) : null}
          {/* 차단 안내를 토큰 상태보다 먼저 둔다. 차단 중에는 '지금 갱신' 도 같은 오류로
              막히므로, 아래 버튼들을 눌러 보기 전에 원인을 알려 줘야 한다. */}
          {blockedAt ? (
            <Alert tone="danger" icon={Ban} title="Meta 가 API 접근을 차단했습니다">
              <p>{ACCESS_BLOCKED_INFO.summary}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {timeAgo(blockedAt)}부터 관측됨 · 자동 요청을 중단했습니다. Meta 쪽 문제를 해결한 뒤
                &lsquo;계정 정보 새로고침&rsquo;으로 연결과 권한을 다시 확인하세요.
              </p>
              <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-4 text-xs">
                {ACCESS_BLOCKED_INFO.actions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ol>
            </Alert>
          ) : null}
          <Alert
            tone={
              token.severity === 'critical'
                ? 'danger'
                : token.severity === 'warn'
                  ? 'warn'
                  : token.severity === 'none'
                    ? 'info'
                    : 'success'
            }
          >
            {token.message}
          </Alert>
          <dl className="mt-3 grid gap-1.5 text-xs md:grid-cols-2">
            <InfoRow
              label="계정"
              value={settings.threads_username ? `@${settings.threads_username}` : '미확인'}
            />
            <InfoRow
              label="만료 예정"
              value={token.expiresAt ? formatSeoul(token.expiresAt) : '미확인'}
            />
          </dl>

          {/* 자동 갱신은 사람이 안 보는 동안 도는 유일한 "실패하면 복구 불가" 경로다.
              60일간 갱신하지 않으면 토큰이 영구 만료되므로, 잡이 언제 돌고 지금 상태에서
              무엇을 할지를 화면에 명시한다 — 잡 목록의 '다음 09:00' 만으로는 알 수 없다. */}
          <div className="mt-3 mb-3 rounded-[var(--radius-md)] bg-muted p-2">
            <p className="mb-1 flex items-center gap-1.5 text-xs font-semibold">
              <RefreshCw size={13} aria-hidden />
              자동 갱신
              {autoRefresh.running && autoRefresh.nextCheckAt ? (
                <Badge tone="info" icon={Clock}>
                  다음 확인 {formatSeoul(autoRefresh.nextCheckAt)}
                </Badge>
              ) : refresherJob?.nextRun ? (
                <Badge tone="info" icon={Clock}>
                  다음 {formatSeoul(refresherJob.nextRun)}
                </Badge>
              ) : (
                <Badge tone="warn" icon={XCircle}>
                  꺼짐 — 서버를 다시 켜면 시작합니다
                </Badge>
              )}
            </p>
            <p className="text-xs text-muted-foreground">{token.autoRefreshNote}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              마지막 발급·갱신{' '}
              {token.obtainedAt
                ? `${timeAgo(token.obtainedAt)} (${formatSeoul(token.obtainedAt)})`
                : '기록 없음'}
              {autoRefresh.lastCheckAt ? ` · 마지막 자동 확인 ${timeAgo(autoRefresh.lastCheckAt)}` : ''}
            </p>
          </div>

          <TokenForm
            hasToken={token.hasToken}
            refreshable={token.refreshable}
            refreshDisabledReason={token.refreshDisabledReason}
            mock={isMockMode()}
            metaAppReady={ready.metaApp}
            redirectUri={optionalEnv('THREADS_REDIRECT_URI') ?? null}
            initialMessage={callbackResult}
          />
        </Card>

      </div>
    </>
  )
}

function InfoRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? 'font-mono' : undefined}>{value}</dd>
    </div>
  )
}
