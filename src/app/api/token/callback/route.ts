/**
 * OAuth 콜백. 이 경로가 Meta 앱 대시보드에 등록한 Redirect URI 와 **문자열이 완전히 같아야** 한다.
 *
 * 흐름: authorization code(1시간·1회용) → short-lived 토큰 → long-lived(60일) → DB 저장
 */
import { cookies } from 'next/headers'
import { logError, logInfo } from '@/lib/activity-log'
import { exchangeCodeForToken, exchangeForLongLivedToken } from '@/lib/clients/threads'
import { requireEnv } from '@/lib/env'
import { saveExchangedToken } from '@/lib/services/token-manager'
import { STATE_COOKIE, backToSettings } from '../oauth-shared'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const url = new URL(request.url)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const denied = url.searchParams.get('error')

  const jar = await cookies()
  const expected = jar.get(STATE_COOKIE)?.value
  jar.delete(STATE_COOKIE) // 1회용

  if (denied) {
    const desc = url.searchParams.get('error_description') ?? denied
    return backToSettings(request, { token_error: `인증이 취소됐습니다: ${desc}` })
  }
  if (!code) {
    return backToSettings(request, {
      token_error: '인증 코드가 없습니다. 설정 화면에서 다시 시작하세요.',
    })
  }
  if (!expected || expected !== state) {
    logError('token', 'OAuth state 불일치 — 요청을 거부했습니다')
    return backToSettings(request, {
      token_error: 'state 값이 일치하지 않습니다. 설정 화면에서 다시 시작하세요.',
    })
  }

  try {
    const appId = requireEnv('META_APP_ID')
    const appSecret = requireEnv('META_APP_SECRET')
    const redirectUri = requireEnv(
      'THREADS_REDIRECT_URI',
      'Meta 대시보드에 저장된 문자열과 완전히 같아야 합니다 (끝의 슬래시까지).',
    )

    const short = await exchangeCodeForToken(code, { appId, appSecret, redirectUri })
    const long = await exchangeForLongLivedToken(short.accessToken, appSecret)
    const saved = await saveExchangedToken(long)

    if (!saved.ok) return backToSettings(request, { token_error: saved.error })

    const who = saved.username ? `@${saved.username}` : saved.userId
    logInfo('token', `OAuth 연결 완료 (${who})`)
    return backToSettings(request, { token_ok: `${who} 계정으로 연결했습니다.` })
  } catch (e) {
    const message = e instanceof Error ? e.message : '알 수 없는 오류'
    logError('token', `OAuth 토큰 교환 실패: ${message}`, { error: e })
    return backToSettings(request, {
      token_error:
        `토큰 교환 실패: ${message} — ` +
        'Redirect URI 문자열 일치와 Threads Tester 수락 여부를 확인하세요. (docs/SETUP_META.md)',
    })
  }
}
