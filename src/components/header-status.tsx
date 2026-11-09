import { AlertTriangle, Ban, CircleDot, FlaskConical, PauseCircle, PlayCircle } from 'lucide-react'
import { getSettings } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { automationRunning } from '@/lib/scheduler'
import { tokenStatus } from '@/lib/services/token-status'
import { apiPause } from '@/lib/api-block'
import Link from 'next/link'
import { coupangPendingApproval } from '@/lib/services/schedule-overview'

/**
 * 헤더에 항상 보이는 운영 상태:
 *   자동/승인 모드 · 스케줄러 on/off · (차단 시) API 차단 · 토큰 남은 일수
 * 토큰은 60일 미갱신 시 영구 만료라 여기서 놓치면 복구가 불가능하다.
 */
export function HeaderStatus() {
  const settings = getSettings()
  const token = tokenStatus(settings)
  const automation = automationRunning()
  const mock = isMockMode()
  // 차단 중에는 토큰 칩이 "D-53" 으로 초록불이라 모든 게 정상인 것처럼 보인다.
  // 자동 요청이 중단된 상태를 별도 칩으로 알린다.
  const pause = mock ? null : apiPause()
  const coupangPending = coupangPendingApproval()

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <Chip
        icon={settings.auto_publish ? PlayCircle : PauseCircle}
        color={settings.auto_publish ? 'var(--status-published)' : 'var(--status-pending)'}
        label={settings.auto_publish ? '자동 게시' : '승인 모드'}
      />
      <Chip
        icon={CircleDot}
        color={automation.posts ? 'var(--chart-1)' : 'var(--c-muted-foreground)'}
        label={automation.posts ? '게시글 자동화 켜짐' : '게시글 자동화 꺼짐'}
        title="스케줄링 관리에서 켜고 끕니다."
      />
      <Chip
        icon={CircleDot}
        color={automation.replies ? 'var(--chart-4)' : 'var(--c-muted-foreground)'}
        label={automation.replies ? '댓글 자동화 켜짐' : '댓글 자동화 꺼짐'}
        title="스케줄링 관리에서 켜고 끕니다."
      />
      {coupangPending.length ? (
        <Link href={`/queue?post=${coupangPending[0].id}#post-${coupangPending[0].id}`} className="hover:underline">
          <Chip icon={AlertTriangle} color="var(--status-pending)" label={`쿠팡글 승인 필요 ${coupangPending.length}`}
            title="자동 게시를 켜도 쿠팡글은 승인해야 올라갑니다" />
        </Link>
      ) : null}
      {mock ? (
        <Chip icon={FlaskConical} color="var(--c-primary)" label="모의 모드" />
      ) : null}
      {pause ? (
        <Chip icon={Ban} color="var(--c-destructive)" title={pause.message}
          label={pause.reason === 'access' ? 'Meta API 차단' : pause.reason === 'auth' ? '토큰 인증 필요'
            : pause.reason === 'permission' ? 'API 권한 확인' : 'API 요청 대기'} />
      ) : null}
      <Chip
        icon={token.severity === 'ok' ? CircleDot : AlertTriangle}
        color={
          token.severity === 'ok'
            ? 'var(--status-published)'
            : token.severity === 'warn'
              ? 'var(--status-pending)'
              : 'var(--c-destructive)'
        }
        label={token.headerLabel}
      />
    </div>
  )
}

function Chip({
  icon: Icon,
  color,
  label,
  title,
}: {
  icon: React.ComponentType<{ size?: number; style?: React.CSSProperties; 'aria-hidden'?: boolean }>
  color: string
  label: string
  title?: string
}) {
  return (
    <span title={title} className="inline-flex items-center gap-1 whitespace-nowrap text-muted-foreground">
      <Icon size={12} style={{ color }} aria-hidden />
      {label}
    </span>
  )
}
