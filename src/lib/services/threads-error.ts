/**
 * Threads API 오류를 사람이 읽고 **행동할 수 있는** 문장으로 바꾼다.
 *
 * 왜 필요한가: Meta 가 주는 문자열은 그대로 보여 주면 아무 도움이 안 된다.
 * `API access blocked.` 를 화면에 띄워 봐야 무엇을 해야 하는지 알 수 없고, 특히 이 오류는
 * 우리 코드나 토큰 문제로 오해하기 쉽다 — 실제로는 Meta 개발자 계정 쪽 차단이라
 * 토큰을 다시 발급받아도 풀리지 않는다(재발급 호출 자체가 같은 오류로 막힌다).
 *
 * 여기 담은 안내는 실제로 이 상태를 관측하고 확인한 내용을 근거로 한다:
 *   - `/me`, `threads_insights`, `threads_publishing_limit`, `refresh_access_token` 전부 동일 오류
 *   - `x-app-usage: {"call_count":0}` → 쿼터 초과가 아니다
 *   - `www-authenticate: OAuth ... "access_denied" "API access blocked."` → 인가 거부
 *   - 차단 전날(관측 기준 하루 전)까지 같은 코드로 게시가 정상 동작했다
 */
import { ThreadsApiError } from '@/lib/clients/threads'

export type ThreadsErrorKind =
  | 'blocked'
  | 'auth'
  | 'rate_limited'
  | 'permission'
  | 'network'
  | 'unknown'

export type ThreadsErrorInfo = {
  kind: ThreadsErrorKind
  /** 한 줄 요약 — 알림·토스트에 쓴다 */
  summary: string
  /** 사람이 다음에 할 일. 없으면 빈 배열 */
  actions: string[]
  /** 원문. 접어서 보여 주거나 로그에만 남긴다 */
  raw: string
  /** 다시 눌러 볼 의미가 있는지 */
  retryable: boolean
}

const BLOCKED_ACTIONS = [
  'developers.facebook.com 에 로그인해 "계정 확인이 필요합니다(Account confirmation needed)" 배너가 있는지 보고, 있으면 본인 확인을 끝내세요.',
  '앱 대시보드에서 위반 알림이나 "필요한 조치(Required actions)" 가 있는지 확인하세요.',
  '비즈니스 인증이 "검토 중" 으로 멈춰 있는지 확인하세요.',
  '확인 화면이 열리지 않으면 비즈니스 관리자에서 앱을 제거한 뒤 다시 추가해 보세요.',
]

/**
 * 오류 하나를 분류한다.
 *
 * 순서가 중요하다: 계정 차단은 code 200 이라 `isPermissionError`(200~299) 와 겹치는데,
 * 후자는 "이 기능만 심사가 안 됐다" 는 뜻이고 전자는 계정 전체가 막힌 것이다.
 * 대처가 완전히 달라서 차단을 먼저 본다.
 */
export function explainThreadsError(e: unknown): ThreadsErrorInfo {
  const raw = e instanceof Error ? e.message : String(e)

  if (!(e instanceof ThreadsApiError)) {
    return { kind: 'unknown', summary: raw, actions: [], raw, retryable: true }
  }

  if (e.isAccessBlocked) {
    return {
      kind: 'blocked',
      summary:
        'Meta 가 이 앱의 API 접근을 막았습니다. 토큰이나 설정 문제가 아니라 개발자 계정·앱 쪽 차단이라 대시보드에서는 풀 수 없습니다.',
      actions: BLOCKED_ACTIONS,
      raw,
      retryable: false,
    }
  }

  if (e.isAuthError) {
    return {
      kind: 'auth',
      summary: '토큰이 만료됐거나 무효합니다. 설정 화면에서 새 토큰을 등록하세요.',
      actions: ['설정 → Threads 토큰에서 새로 발급받은 토큰을 붙여넣으세요.'],
      raw,
      retryable: false,
    }
  }

  if (e.isRateLimited) {
    return {
      kind: 'rate_limited',
      summary: 'API 호출 한도를 넘었습니다. 다음 주기에 자동으로 다시 시도합니다.',
      actions: ['한도는 24시간 이동 윈도우라 시간이 지나면 회복됩니다. 수동 수집을 연타하지 마세요.'],
      raw,
      retryable: true,
    }
  }

  if (e.isPermissionError) {
    return {
      kind: 'permission',
      summary: '이 기능에 필요한 권한이 아직 승인되지 않았습니다.',
      actions: ['앱 심사가 필요한 기능입니다. 승인 전에는 사용할 수 없습니다.'],
      raw,
      retryable: false,
    }
  }

  if (e.status === 0) {
    return {
      kind: 'network',
      summary: 'Threads API 에 연결하지 못했습니다. 네트워크를 확인하세요.',
      actions: [],
      raw,
      retryable: true,
    }
  }

  return { kind: 'unknown', summary: raw, actions: [], raw, retryable: true }
}

/**
 * 이미 문자열로만 남은 오류(수집 결과의 `errors[]` 등)에서 계정 차단을 알아본다.
 *
 * 서비스 계층이 예외를 문장으로 바꿔 모아 두는 구조라, 화면에서는 객체가 아니라 문자열만
 * 손에 남는다. 차단은 안내가 가장 필요한 상황이라 문자열로도 판별할 수 있게 열어 둔다.
 */
export function looksAccessBlocked(message: string): boolean {
  return /API access blocked/i.test(message)
}

/** 차단 안내를 문자열만 있을 때도 쓸 수 있게 노출한다. */
export const ACCESS_BLOCKED_INFO: ThreadsErrorInfo = {
  kind: 'blocked',
  summary:
    'Meta 가 이 앱의 API 접근을 막았습니다. 토큰이나 설정 문제가 아니라 개발자 계정·앱 쪽 차단이라 대시보드에서는 풀 수 없습니다.',
  actions: BLOCKED_ACTIONS,
  raw: 'API access blocked.',
  retryable: false,
}
