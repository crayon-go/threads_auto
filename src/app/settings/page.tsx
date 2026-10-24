import { Ban, CheckCircle2, Clock, KeyRound, Plug, RefreshCw, Timer, XCircle } from 'lucide-react'
import { Alert, Badge, Card, CardTitle, PageHeader } from '@/components/ui'
import { ScheduleForm } from './schedule-form'
import { TokenForm } from './token-form'
import type { ActionResult } from './actions'
import { getSettings, publicSettings } from '@/lib/settings'
import { scheduleEditVersion } from '@/lib/services/edit-versions'
import { tokenStatus } from '@/lib/services/token-status'
import { tokenAutoRefreshState } from '@/lib/services/token-autorefresh'
import {
  claudeBackend,
  integrationReadiness,
  isMockMode,
  isSchedulerEnabled,
  mediaHost,
  optionalEnv,
} from '@/lib/env'
import { formatSeoul, timeAgo } from '@/lib/time'
import { imageDeployments, imageEnvNames, imageProvider, isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isSchedulerRunning, schedulerStatus } from '@/lib/scheduler'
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
  const backend = claudeBackend()
  // Bedrock 과 1st party 는 모델 ID 형식이 다르므로(global. 접두사) 실제 값을 보여 준다.
  const claudeModel =
    optionalEnv('CLAUDE_MODEL') ??
    (backend === 'bedrock' ? 'global.anthropic.claude-opus-5-5' : 'claude-opus-5-5')
  const provider = imageProvider()
  const imageDeployment = imageDeployments()[0]
  // 이 프로세스에서 실제로 등록됐는지 — ENABLE_SCHEDULER 값과 다를 수 있다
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
      <PageHeader
        title="설정"
        description="게시 스케줄, 연동 상태, 토큰을 관리합니다. 페르소나는 왼쪽 메뉴의 '페르소나' 에서 편집합니다."
      />

      <div className="flex flex-col gap-3">
        <Card as="section">
          <CardTitle icon={Plug}>연동 상태</CardTitle>
          <p className="mb-3 text-xs text-muted-foreground">
            환경변수는 <code className="font-mono">.env.local</code> 에서 설정합니다. 값을 바꾼 뒤에는
            서버를 재시작해야 반영됩니다.
          </p>
          <ul className="grid gap-1.5 md:grid-cols-2">
            <ReadyRow
              ok={ready.anthropic}
              label={
                backend === 'bedrock'
                  ? 'Claude (AWS Bedrock)'
                  : backend === 'anthropic'
                    ? 'Claude (Anthropic API)'
                    : 'Claude API 키'
              }
              hint={
                backend === 'bedrock'
                  ? `AWS_BEARER_TOKEN_BEDROCK · ${optionalEnv('BEDROCK_REGION') ?? 'ap-northeast-2'} · ${claudeModel}`
                  : backend === 'anthropic'
                    ? `ANTHROPIC_API_KEY · ${claudeModel}`
                    : 'AWS_BEARER_TOKEN_BEDROCK 또는 ANTHROPIC_API_KEY — 글·답글 생성'
              }
            />
            <ReadyRow
              ok={isAzureImageConfigured()}
              label={provider === 'ftllab' ? '이미지 (FTL Lab 게이트웨이)' : provider === 'azure' ? 'Azure OpenAI 이미지' : '이미지 API'}
              hint={!provider ? 'IMAGE_PROVIDER 는 azure 또는 ftllab' : isAzureImageConfigured() && imageDeployment
                ? `${imageDeployment} · 사진 변형` : `${imageEnvNames().join(' / ')} · 사진 변형`}
            />
            <ReadyRow
              ok={ready.metaApp}
              label="Meta 앱"
              hint="META_APP_ID / META_APP_SECRET — OAuth·토큰 교환에 필요"
            />
            <ReadyRow
              ok={ready.r2}
              label="Cloudflare R2"
              hint="R2_* — 이미지·비디오 공개 URL 발급"
            />
          </ul>
          {ready.anthropic ? <p className="mt-2 text-xs text-muted-foreground">글·답글 작성, 소재 기획·편집, 사진 검사·분류, 스팸 판단, 태그 제안, 삭제 사유 통합에 위 Claude 모델을 공통으로 사용합니다.</p> : null}
          <dl className="mt-3 grid gap-1.5 border-t border-border pt-3 text-xs md:grid-cols-3">
            <InfoRow
              label="스케줄러"
              value={
                schedulerOn
                  ? `실행 중 (잡 ${jobs.filter((j) => j.running).length}개)`
                  : isSchedulerEnabled()
                    ? '설정됨 — 서버 재시작 후 실행'
                    : '정지 (ENABLE_SCHEDULER=0)'
              }
            />
            <InfoRow
              label="미디어 호스팅"
              value={mediaHost() === 'r2' ? 'Cloudflare R2' : 'cloudflared 터널'}
            />
            <InfoRow label="Threads API" value={isMockMode() ? '모의 모드 (호출 안 함)' : '실제 호출'} />
          </dl>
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

        <Card as="section">
          <CardTitle icon={Timer}>스케줄러 잡</CardTitle>
          {schedulerOn ? (
            <p className="mb-3 text-xs text-muted-foreground">
              시각은 모두 한국 시간 기준입니다. 잡이 겹치면 이전 실행이 끝날 때까지 건너뜁니다.
            </p>
          ) : (
            <Alert tone="warn">
              스케줄러가 이 프로세스에서 실행되지 않아 예약·생성·게시가 자동으로 진행되지 않습니다.
              <code className="ml-1 font-mono">ENABLE_SCHEDULER=1</code> 로 두고 서버를 다시 시작하세요.
            </Alert>
          )}
          <ul className="mt-3 flex flex-col gap-1.5">
            {jobs.map((job) => (
              <li
                key={job.name}
                className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-border pb-1.5 last:border-0 last:pb-0"
              >
                <span className="text-[15px] font-medium">{job.label}</span>
                <span className="tnum text-[13px] text-muted-foreground">{job.every}</span>
                {job.nextRun ? (
                  <Badge tone="info" icon={Clock}>
                    다음 {formatSeoul(job.nextRun)}
                  </Badge>
                ) : (
                  <Badge tone="neutral" icon={XCircle}>
                    정지
                  </Badge>
                )}
                <span className="w-full text-[13px] text-muted-foreground">{job.description}</span>
              </li>
            ))}
          </ul>
        </Card>

        {/* 시크릿을 뺀 뷰를 넘긴다 — props 는 HTML 에 평문 직렬화되므로 settings 원본은 금지 */}
        <ScheduleForm settings={publicSettings(settings)} version={scheduleEditVersion(settings)} />
      </div>
    </>
  )
}

function ReadyRow({ ok, label, hint }: { ok: boolean; label: string; hint: string }) {
  const Icon = ok ? CheckCircle2 : XCircle
  return (
    <li className="flex items-start gap-2">
      <Icon
        size={15}
        aria-hidden
        className="mt-[2px] shrink-0"
        style={{ color: ok ? 'var(--status-published)' : 'var(--c-muted-foreground)' }}
      />
      <span className="min-w-0">
        <span className="block text-[15px] font-medium">
          {label}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
            {ok ? '설정됨' : '미설정'}
          </span>
        </span>
        <span className="block font-mono text-[13px] text-muted-foreground">{hint}</span>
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
