/**
 * Meta 의 계정·앱 단위 API 차단 상태를 기억한다.
 *
 * 왜 별도 모듈인가: 기록은 API 클라이언트(`lib/clients/threads`)가 하고, 읽기는 화면
 * 여러 곳(헤더 칩, 홈 배너, 설정)이 한다. 클라이언트가 안내 문구 모듈을 임포트하면
 * 순환 참조가 되므로, 설정만 만지는 얇은 모듈을 가운데 둔다.
 *
 * 왜 상태를 저장해야 하는가: 차단 중에도 토큰은 멀쩡하다. 만료일이 그대로라 헤더에는
 * "토큰 D-53" 이 떠 있는데 게시·지표 수집·답글이 전부 실패한다. 사용자가 분석 화면의
 * 수집 버튼을 눌러 보기 전까지 아무 신호가 없다 — 그게 이번 문제의 본질이었다.
 * 그래서 API 응답을 관측한 결과를 남겨 어느 화면에서든 같은 사실을 보여 준다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { getSetting, setSetting } from '@/lib/settings'
import { nowIso } from '@/lib/time'

/**
 * 차단 여부를 관측 결과로 갱신한다. **값이 바뀔 때만 쓴다** — 모든 API 호출마다 DB 를
 * 건드리면 요청당 쓰기가 한 번씩 늘어난다.
 *
 * @param blocked 이번 응답이 `API access blocked.` 였는지
 */
export function noteApiBlocked(blocked: boolean): void {
  let previous: string
  try {
    previous = getSetting('api_blocked_at')
  } catch {
    return // DB 준비 전이면 기록할 곳이 없다 — 호출 자체를 막을 이유는 없다
  }

  if (blocked) {
    if (previous) return // 이미 차단으로 표시돼 있다. 처음 관측된 시각을 유지한다.
    setSetting('api_blocked_at', nowIso())
    logWarn('threads', 'Meta 가 API 접근을 차단했습니다 — 게시·수집·답글이 모두 멈춥니다')
    return
  }

  if (!previous) return
  setSetting('api_blocked_at', '')
  logInfo('threads', 'API 차단이 풀렸습니다 — 정상 응답을 받았습니다')
}

/** 차단이 관측된 시각. 차단 상태가 아니면 null. */
export function apiBlockedAt(): string | null {
  try {
    return getSetting('api_blocked_at') || null
  } catch {
    return null
  }
}

export function isApiBlocked(): boolean {
  return apiBlockedAt() !== null
}
