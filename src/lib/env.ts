/** 환경변수 접근을 한 곳에 모아 오타와 누락 판정을 통일한다. */

export function isMockMode(): boolean {
  return process.env.THREADS_MOCK === '1'
}

export function isSchedulerEnabled(): boolean {
  return process.env.ENABLE_SCHEDULER === '1'
}

export function mediaHost(): 'r2' | 'tunnel' {
  return process.env.MEDIA_HOST === 'tunnel' ? 'tunnel' : 'r2'
}

/**
 * Claude 를 어느 경로로 호출할지. Bedrock 키가 있으면 그쪽을 우선한다.
 *
 * 두 경로는 **모델 ID 형식이 다르다** — Bedrock 은 `global.anthropic.claude-opus-5`,
 * 1st party 는 `claude-opus-5`. 그래서 경로를 바꿀 때 CLAUDE_MODEL 도 함께 바꿔야 한다.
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
    azureImage: Boolean(process.env.AZURE_OPENAI_API_KEY && process.env.AZURE_OPENAI_ENDPOINT),
    metaApp: Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET),
    r2: Boolean(
      process.env.R2_ACCOUNT_ID &&
        process.env.R2_ACCESS_KEY_ID &&
        process.env.R2_SECRET_ACCESS_KEY &&
        process.env.R2_BUCKET,
    ),
  }
}
