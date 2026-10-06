import type { Settings } from '@/lib/settings'

export type TokenSeverity = 'none' | 'ok' | 'warn' | 'critical'

export type TokenStatus = {
  hasToken: boolean
  expiresAt: string | null
  /** 마지막으로 발급·갱신된 시각. 자동 갱신이 실제로 동작했는지 보는 유일한 근거다. */
  obtainedAt: string | null
  daysLeft: number | null
  expired: boolean
  /** refresh_access_token 은 발급 후 24시간이 지나야 호출 가능 */
  refreshable: boolean
  refreshDisabledReason: string | null
  severity: TokenSeverity
  headerLabel: string
  message: string
  /** 자동 갱신(앱이 켜져 있는 동안 6시간마다 확인)이 지금 상태에서 무엇을 할지 — 설정 화면에 그대로 보여 준다 */
  autoRefreshNote: string
}

const DAY_MS = 86_400_000

/**
 * 토큰 상태 판정.
 * 장기 토큰은 60일이고, 60일 안에 한 번도 갱신하지 않으면 영구 만료돼 복구가 불가능하다.
 * 그래서 7일 이하를 warn, 2일 이하 또는 만료를 critical 로 본다. 앱은 14일 이내부터 자동 갱신한다 (token-autorefresh).
 */
export function tokenStatus(settings: Settings): TokenStatus {
  const token = settings.threads_access_token
  if (!token) {
    return {
      hasToken: false,
      expiresAt: null,
      obtainedAt: null,
      daysLeft: null,
      expired: false,
      refreshable: false,
      refreshDisabledReason: '저장된 토큰이 없습니다.',
      severity: 'none',
      headerLabel: '토큰 없음',
      message: '설정 화면에서 Threads 액세스 토큰을 등록해야 게시가 가능합니다.',
      autoRefreshNote: '토큰이 없어 자동 갱신은 아무 일도 하지 않습니다.',
    }
  }

  const expiresAt = settings.token_expires_at || null
  const obtainedAt = settings.token_obtained_at || null

  const expMs = expiresAt ? new Date(expiresAt).getTime() : NaN
  const now = Date.now()
  const daysLeft = Number.isNaN(expMs) ? null : Math.floor((expMs - now) / DAY_MS)
  const expired = Number.isFinite(expMs) && expMs <= now

  const obtainedMs = obtainedAt ? new Date(obtainedAt).getTime() : NaN
  const refreshable = Number.isFinite(obtainedMs) && now - obtainedMs >= DAY_MS &&
    Number.isFinite(expMs) && !expired
  const unavailableNote = !Number.isFinite(obtainedMs) || !Number.isFinite(expMs)
    ? '발급 시각 또는 만료일을 몰라 갱신할 수 없습니다. "계정 정보 새로고침"을 실행하세요.'
    : '발급 후 24시간이 지나야 갱신할 수 있습니다 (Threads API 제약).'
  const refreshDisabledReason = refreshable ? null : expired
    ? '토큰이 만료됐습니다. 새로 발급받아 등록하세요.'
    : unavailableNote

  if (daysLeft === null) {
    return {
      hasToken: true,
      expiresAt,
      obtainedAt,
      daysLeft: null,
      expired,
      refreshable,
      refreshDisabledReason,
      severity: 'warn',
      headerLabel: '토큰 만료일 미확인',
      message:
        '토큰은 있지만 만료일을 모릅니다. 설정 화면에서 "계정 정보 새로고침"을 실행하세요.',
      autoRefreshNote:
        '만료일을 몰라 자동 갱신이 시점을 판단할 수 없습니다. 만료일을 먼저 확인하세요.',
    }
  }

  if (expired) {
    return {
      hasToken: true,
      expiresAt,
      obtainedAt,
      daysLeft,
      expired,
      refreshable: false,
      refreshDisabledReason,
      severity: 'critical',
      headerLabel: '토큰 만료됨',
      message:
        '토큰이 만료됐습니다. 만료된 토큰은 갱신할 수 없으니 새로 발급받아 등록해야 합니다.',
      autoRefreshNote: '만료된 토큰은 자동 갱신으로 되살릴 수 없습니다. 새로 발급이 필요합니다.',
    }
  }

  if (daysLeft <= 2) {
    const remaining = daysLeft === 0 ? `${Math.ceil((expMs - now) / 3_600_000)}시간` : `${daysLeft}일`
    return {
      hasToken: true,
      expiresAt,
      obtainedAt,
      daysLeft,
      expired,
      refreshable,
      refreshDisabledReason,
      severity: 'critical',
      headerLabel: daysLeft === 0 ? `토큰 ${remaining} 남음` : `토큰 D-${daysLeft}`,
      message: `토큰이 ${remaining} 뒤 만료됩니다. ${refreshable ? '지금 갱신하세요.' : unavailableNote} 만료 후에는 갱신이 불가능합니다.`,
      autoRefreshNote: refreshable
        ? '앱이 켜져 있으면 6시간 안에 자동으로 갱신됩니다. 앱을 꺼 둘 예정이면 지금 수동 갱신하세요.'
        : unavailableNote,
    }
  }

  if (daysLeft <= 7) {
    return {
      hasToken: true,
      expiresAt,
      obtainedAt,
      daysLeft,
      expired,
      refreshable,
      refreshDisabledReason,
      severity: 'warn',
      headerLabel: `토큰 D-${daysLeft}`,
      message: `토큰이 ${daysLeft}일 뒤 만료됩니다. 앱이 켜져 있으면 자동으로 갱신됩니다.`,
      autoRefreshNote: refreshable
        ? '앱이 켜져 있으면 6시간 안에 자동으로 갱신해 60일이 다시 채워집니다.'
        : unavailableNote,
    }
  }

  return {
    hasToken: true,
    expiresAt,
    obtainedAt,
    daysLeft,
    expired,
    refreshable,
    refreshDisabledReason,
    severity: 'ok',
    headerLabel: `토큰 D-${daysLeft}`,
    message: `토큰이 정상입니다. ${daysLeft}일 남았습니다.`,
    // 만료 14일 이내부터만 갱신하는 이유: 갱신은 60일을 다시 채우는 것이므로 매일 해도
    // 이득이 없고 호출만 낭비된다.
    autoRefreshNote: !Number.isFinite(obtainedMs) ? unavailableNote
      : daysLeft <= 14 ? (refreshable ? '앱이 켜져 있으면 6시간 안에 자동으로 갱신됩니다.' : unavailableNote)
        : `만료 14일 이내가 되면 앱이 자동으로 갱신합니다 (${daysLeft - 14}일 후부터, 앱이 켜져 있는 동안 6시간마다 확인).`,
  }
}
