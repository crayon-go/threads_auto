import { Ban, CheckCircle2, ChevronRight, Clock, Image as ImageIcon, KeyRound, MessageSquare, Plug, RefreshCw, Send, Timer, XCircle, type LucideIcon } from 'lucide-react'
import { Alert, Badge, Card, CardTitle, PageHeader } from '@/components/ui'
import { ScheduleForm } from './schedule-form'
import { OperationPanel } from './operation-panel'
import { TokenForm } from './token-form'
import type { ActionResult } from './actions'
import { getSettings, publicSettings } from '@/lib/settings'
import { scheduleEditVersion } from '@/lib/services/edit-versions'
import { tokenStatus } from '@/lib/services/token-status'
import { tokenAutoRefreshState } from '@/lib/services/token-autorefresh'
import {
  integrationReadiness,
  isMockMode,
  mediaHost,
  optionalEnv,
} from '@/lib/env'
import { formatSeoul, timeAgo } from '@/lib/time'
import { imageDeployments, imageEnvNames, imageProvider, isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isSchedulerRunning, schedulerStatus } from '@/lib/scheduler'
import type { JobGroup } from '@/lib/scheduler/jobs'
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
  const provider = imageProvider()
  // 이 프로세스에서 실제로 등록됐는지 — 저장된 스위치 값과 다를 수 있다
  // (설정 직후 재시작 전, 또는 등록 실패). 실제 상태를 보여 주는 쪽이 유용하다.
  const jobs = schedulerStatus()
  const schedulerOn = isSchedulerRunning()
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
        <OperationPanel
          initial={{
            schedulerOn,
            threadsMock: isMockMode(),
            mediaHost: mediaHost(),
            publicBaseUrl: settings.public_base_url,
            imageProvider: provider === 'azure' ? 'azure' : 'ftllab',
            imageDefault: imageDeployments()[0] === 'gpt-image-2.5-flare' ? 'gpt-image-2.5-flare' : 'gpt-image-2.5-sunburst',
          }}
        />

        <Card as="section">
          <CardTitle icon={Plug}>연동 상태</CardTitle>
          <ul className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <StatusTile ok={ready.anthropic} label="글 생성 AI" state={ready.anthropic ? '연결됨' : '미설정'}
              missing={ready.anthropic ? undefined : 'AWS_BEARER_TOKEN_BEDROCK'} />
            <StatusTile ok={isAzureImageConfigured()} label="사진 변형 AI" state={isAzureImageConfigured() ? '연결됨' : '미설정'}
              missing={isAzureImageConfigured() ? undefined : imageEnvNames().join(', ')} />
            <StatusTile ok={ready.metaApp} label="Threads 앱" state={ready.metaApp ? '연결됨' : '미설정'}
              missing={ready.metaApp ? undefined : 'META_APP_ID, META_APP_SECRET'} />
            <StatusTile ok={ready.r2} label="사진 저장소 (R2)" state={ready.r2 ? '연결됨' : '미설정'}
              missing={ready.r2 ? undefined : 'R2_*'} />
          </ul>
        </Card>

        {/* 시크릿을 뺀 뷰를 넘긴다 — props 는 HTML 에 평문 직렬화되므로 settings 원본은 금지 */}
        <ScheduleForm settings={publicSettings(settings)} version={scheduleEditVersion(settings)} />

        <Card as="section">
          <CardTitle
            icon={Timer}
            action={schedulerOn ? <Badge tone="success" icon={CheckCircle2}>실행 중</Badge> : <Badge tone="neutral" icon={XCircle}>꺼짐</Badge>}
          >
            자동 작업
          </CardTitle>
          {!schedulerOn ? (
            <Alert tone="warn">
              스케줄러가 꺼져 있어 아래 작업이 자동으로 돌지 않습니다. 맨 위 &lsquo;운영&rsquo;에서 켜세요.
            </Alert>
          ) : null}
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            {JOB_GROUPS.map((group) => {
              const items = jobs.filter((j) => j.group === group.key)
              if (items.length === 0) return null
              return (
                <section
                  key={group.key}
                  className={`rounded-[var(--radius-md)] border border-border p-3 ${group.flow ? 'lg:col-span-2' : ''}`}
                  style={{ borderLeft: `4px solid ${group.color}` }}
                >
                  <h3 className="mb-2 flex items-center gap-1.5 text-[15px] font-semibold">
                    <group.icon size={15} aria-hidden style={{ color: group.color }} />
                    {group.title}
                    <span className="text-xs font-normal text-muted-foreground">{group.summary}</span>
                  </h3>
                  <ol className={`grid gap-2 ${group.flow ? 'md:grid-cols-3' : items.length > 1 ? 'sm:grid-cols-2' : ''}`}>
                    {items.map((job, i) => (
                      <li key={job.name} className="relative flex flex-col gap-1 rounded-[var(--radius-md)] bg-muted p-2.5">
                        <span className="flex items-center gap-1.5 text-[15px] font-medium">
                          {group.flow ? (
                            <span className="tnum inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white" style={{ background: group.color }}>
                              {i + 1}
                            </span>
                          ) : null}
                          {job.label}
                        </span>
                        <span className="text-[13px] text-muted-foreground">{job.description}</span>
                        <span className="tnum mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 pt-1 text-xs text-muted-foreground">
                          <span>{job.name === 'reply-monitor' ? `${settings.reply_check_interval_min}분마다` : job.every}</span>
                          {job.nextRun ? (
                            <Badge tone="info" icon={Clock}>다음 {formatSeoul(job.nextRun)}</Badge>
                          ) : (
                            <Badge tone="neutral" icon={XCircle}>정지</Badge>
                          )}
                        </span>
                        {group.flow && i < items.length - 1 ? (
                          <ChevronRight size={18} aria-hidden className="absolute top-1/2 -right-[17px] z-10 hidden -translate-y-1/2 text-muted-foreground md:block" />
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </section>
              )
            })}
          </div>
        </Card>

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
          <dl className="mt-3 grid gap-1.5 text-xs md:grid-cols-3">
            <InfoRow
              label="계정"
              value={settings.threads_username ? `@${settings.threads_username}` : '미확인'}
            />
            <InfoRow label="사용자 ID" value={settings.threads_user_id || '미확인'} mono />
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

/** 역할별 묶음. flow 인 묶음은 번호와 화살표로 순서를 보여 준다. */
const JOB_GROUPS: { key: JobGroup; title: string; summary: string; icon: LucideIcon; color: string; flow?: boolean }[] = [
  { key: 'posting', title: '글 게시', summary: '계획 → 작성 → 게시', icon: Send, color: 'var(--chart-1)', flow: true },
  { key: 'media', title: '사진 준비', summary: '등록 → 검사 → 변형', icon: ImageIcon, color: 'var(--chart-2)', flow: true },
  { key: 'engagement', title: '댓글·성과', summary: '반응 모으기', icon: MessageSquare, color: 'var(--chart-4)' },
  { key: 'account', title: '계정', summary: '연결 유지', icon: KeyRound, color: 'var(--chart-3)' },
]

function StatusTile({ ok, label, state, missing }: { ok: boolean; label: string; state: string; missing?: string }) {
  const Icon = ok ? CheckCircle2 : XCircle
  return (
    <li className="flex items-start gap-2 rounded-[var(--radius-md)] bg-muted px-2.5 py-2">
      <Icon
        size={16}
        aria-hidden
        className="mt-[2px] shrink-0"
        style={{ color: ok ? 'var(--status-published)' : 'var(--c-muted-foreground)' }}
      />
      <span className="min-w-0">
        <span className="block text-[15px] font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{state}</span>
        {missing ? <span className="block break-all font-mono text-xs text-muted-foreground">{missing}</span> : null}
      </span>
    </li>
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
