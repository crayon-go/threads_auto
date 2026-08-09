import { NextResponse } from 'next/server'

export const STATE_COOKIE = 'ta_oauth_state'

/**
 * 설정 화면으로 되돌린다.
 * NextResponse.redirect 는 절대 URL 을 요구하므로 요청 URL 을 기준으로 만든다
 * (https 개발 서버와 http 를 모두 지원하려면 하드코딩하면 안 된다).
 */
export function backToSettings(request: Request, params: Record<string, string>): NextResponse {
  const url = new URL('/settings', request.url)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  return NextResponse.redirect(url, { status: 303 })
}
