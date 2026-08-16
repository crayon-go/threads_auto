import { AlertTriangle, Ban, CircleDot, FlaskConical, PauseCircle, PlayCircle } from 'lucide-react'
import { getSettings } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { tokenStatus } from '@/lib/services/token-status'
import { isApiBlocked } from '@/lib/api-block'

/**
 * 헤더에 항상 보이는 운영 상태:
 *   자동/승인 모드 · 스케줄러 on/off · (차단 시) API 차단 · 토큰 남은 일수
 * 토큰은 60일 미갱신 시 영구 만료라 여기서 놓치면 복구가 불가능하다.
 */
export function HeaderStatus() {
  const settings = getSettings()
  const token = tokenStatus(settings)
  const schedulerOn = process.env.ENABLE_SCHEDULER === '1'
  const mock = isMockMode()
  // 차단 중에는 토큰 칩이 "D-53" 으로 초록불이라 모든 게 정상인 것처럼 보인다.
  // 실제로는 게시·수집·답글이 전부 실패하므로 칩을 하나 더 띄운다.
  const blocked = isApiBlocked()

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <Chip
        icon={settings.auto_publish ? PlayCircle : PauseCircle}
        color={settings.auto_publish ? 'var(--status-published)' : 'var(--status-pending)'}
        label={settings.auto_publish ? '자동 게시' : '승인 모드'}
      />
      <Chip
        icon={CircleDot}
        color={schedulerOn ? 'var(--status-published)' : 'var(--c-muted-foreground)'}
        label={schedulerOn ? '스케줄러 실행 중' : '스케줄러 정지'}
      />
      {mock ? (
        <Chip icon={FlaskConical} color="var(--c-primary)" label="모의 모드" />
      ) : null}
      {blocked ? (
        <Chip icon={Ban} color="var(--c-destructive)" label="Meta API 차단" />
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
}: {
  icon: React.ComponentType<{ size?: number; style?: React.CSSProperties; 'aria-hidden'?: boolean }>
  color: string
  label: string
}) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-muted-foreground">
      <Icon size={12} style={{ color }} aria-hidden />
      {label}
    </span>
  )
}
