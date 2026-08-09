/**
 * OAuth 시작. state 를 쿠키에 심고 Threads 인증 화면으로 보낸다.
 * (Server Action 에서는 리다이렉트와 쿠키 설정을 한 번에 하기 번거로워 라우트로 둔다.)
 */
import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { REQUIRED_SCOPES, buildAuthorizeUrl } from '@/lib/clients/threads'
import { optionalEnv } from '@/lib/env'
import { logWarn } from '@/lib/activity-log'
import { STATE_COOKIE, backToSettings } from '../oauth-shared'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const appId = optionalEnv('META_APP_ID')
  const redirectUri = optionalEnv('THREADS_REDIRECT_URI')

  if (!appId || !redirectUri) {
    return backToSettings(request, {
      token_error: '.env.local 에 META_APP_ID 와 THREADS_REDIRECT_URI 를 먼저 채우세요.',
    })
  }
  if (!redirectUri.startsWith('https://')) {
    logWarn('token', 'THREADS_REDIRECT_URI 가 HTTPS 가 아닙니다 — Meta 는 http 를 거부합니다.')
    return backToSettings(request, {
      token_error: 'THREADS_REDIRECT_URI 는 https:// 로 시작해야 합니다. (docs/SETUP_META.md)',
    })
  }

  const state = randomBytes(16).toString('hex')
  const authorizeUrl = buildAuthorizeUrl({ appId, redirectUri, scopes: REQUIRED_SCOPES, state })

  const res = NextResponse.redirect(authorizeUrl, { status: 303 })
  res.cookies.set(STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    // 로컬 https 개발 서버와 http 를 모두 지원하려면 요청 프로토콜을 따라야 한다
    secure: new URL(request.url).protocol === 'https:',
    path: '/',
    maxAge: 600,
  })
  return res
}
