/**
 * 환경변수 접근을 한 곳에 모아 오타와 누락 판정을 통일한다.
 *
 * 운영 스위치(스케줄러·모의 모드·미디어 호스팅)는 2026-10-30 부터 .env.local 이 아니라
 * 설정 화면에서 바꾸는 DB 설정이다. 부르는 쪽을 바꾸지 않으려고 이름은 그대로 둔다.
 */
import { getSetting } from '@/lib/settings'
import { DEFAULT_SETTINGS, type Settings } from '@/lib/default-settings'

/** DB 를 아직 열 수 없을 때(부팅 실패 등)는 기본값으로 본다. */
function setting<K extends keyof Settings>(key: K): Settings[K] {
  try {
    return getSetting(key)
  } catch {
    return DEFAULT_SETTINGS[key]
  }
}

export function isMockMode(): boolean {
  return setting('threads_mock')
}

/** 게시글 자동화 — 하루 계획·글쓰기·게시·사진 준비 */
export function isPostAutomationEnabled(): boolean {
  return setting('scheduler_enabled')
}

/** 댓글 자동화 — 댓글 수집·답글 초안·자동 게시 */
export function isReplyAutomationEnabled(): boolean {
  return setting('reply_scheduler_enabled')
}

/** 사진 자동 검사 — 두 자동화와 따로 켜고 끈다 */
export function isScreenAutomationEnabled(): boolean {
  return setting('media_screen_auto')
}

/** 스케줄러를 돌릴지 — 게시글·댓글 자동화·사진 자동 검사 중 하나라도 켜져 있으면 돈다 */
export function isSchedulerEnabled(): boolean {
  return isPostAutomationEnabled() || isReplyAutomationEnabled() || isScreenAutomationEnabled()
}

export function mediaHost(): 'r2' | 'tunnel' {
  return setting('media_host') === 'tunnel' ? 'tunnel' : 'r2'
}

/** media_host='tunnel' 일 때 쓰는 공개 주소. 비어 있으면 undefined */
export function publicBaseUrl(): string | undefined {
  return setting('public_base_url').trim() || undefined
}

/**
 * Claude 를 어느 경로로 호출할지. Bedrock 키가 있으면 그쪽을 우선한다.
 *
 * Bedrock은 모델/추론 프로파일 ID 또는 application inference profile ARN을 그대로 받는다.
 * 1st party와 식별자 형식이 다르므로 경로를 바꿀 때 CLAUDE_MODEL도 함께 바꿔야 한다.
 */
export function claudeBackend(): 'bedrock' | 'anthropic' | 'none' {
  if (process.env.AWS_BEARER_TOKEN_BEDROCK) return 'bedrock'
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic'
  return 'none'
}

/** 값이 없으면 명확한 안내와 함께 던진다 (원인 추적이 쉬워진다). */
export function requireEnv(name: string, hint?: string): string {
  const v = process.env[name]
  if (!v) {
    throw new Error(
      `.env.local 에 ${name} 이(가) 없습니다.${hint ? ` ${hint}` : ''}`,
    )
  }
  return v
}

export function optionalEnv(name: string): string | undefined {
  return process.env[name] || undefined
}

/** 각 연동의 준비 상태 — 설정 화면과 홈에서 안내 배너를 띄우는 데 쓴다. */
export function integrationReadiness() {
  return {
    anthropic: claudeBackend() !== 'none',
    metaApp: Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET),
    r2: Boolean(
      process.env.R2_ACCOUNT_ID &&
        process.env.R2_ACCESS_KEY_ID &&
        process.env.R2_SECRET_ACCESS_KEY &&
        process.env.R2_BUCKET,
    ),
  }
}
