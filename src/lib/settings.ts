import { getDb } from '@/lib/db'
import {
  DEFAULT_SETTINGS,
  SECRET_SETTING_KEYS,
  type PublicSettings,
  type Settings,
} from '@/lib/default-settings'

export type { PublicSettings, Settings }
export { DEFAULT_SETTINGS, SECRET_SETTING_KEYS }

/**
 * 시크릿을 뺀 설정. **클라이언트 컴포넌트에 설정을 넘길 때는 반드시 이걸 쓴다.**
 * `getSettings()` 결과를 그대로 넘기면 토큰이 RSC 페이로드로 HTML 에 실린다.
 */
export function publicSettings(settings: Settings = getSettings()): PublicSettings {
  const out: Record<string, unknown> = { ...settings }
  for (const key of SECRET_SETTING_KEYS) delete out[key]
  return out as PublicSettings
}

/*
 * 회귀 방지 (컴파일 타임).
 *
 * 이 취약점은 한 번 실제로 터졌다: settings 객체를 클라이언트 컴포넌트에 통째로 넘겨
 * 액세스 토큰과 서명키가 /settings 페이지 HTML 에 평문으로 실렸다. 원인은 코드가 아니라
 * "새 시크릿 키를 추가할 때 SECRET_SETTING_KEYS 에 넣는 걸 잊는다" 는 사람의 실수다.
 *
 * 그래서 시크릿으로 보이는 이름(token/secret/key/password)이 PublicSettings 에 남아 있으면
 * 빌드를 깨뜨린다. 런타임 테스트는 잊고 지나칠 수 있지만 빌드 실패는 지나칠 수 없다.
 *
 * 새 키가 여기서 걸렸다면 둘 중 하나를 하면 된다:
 *   - 시크릿이면 → SECRET_SETTING_KEYS 에 추가
 *   - 시크릿이 아니면 → 아래 KnownSafe 에 이름을 추가하고 왜 안전한지 적는다
 */
type SecretLike<K> = K extends `${string}token${string}` | `${string}token`
  ? K
  : K extends `${string}secret${string}`
    ? K
    : K extends `${string}password${string}`
      ? K
      : never

/** 이름에 token/secret 이 들어가지만 시크릿이 아닌 키 — 각각 이유를 적는다. */
type KnownSafe =
  // 만료·발급 시각일 뿐 토큰 값이 아니다. 화면에 D-day 를 보여 주려면 필요하다.
  | 'token_expires_at'
  | 'token_obtained_at'
  | 'token_revision'
  | 'token_credential_revision'

type LeakedSecrets = Exclude<SecretLike<keyof PublicSettings>, KnownSafe>

/**
 * `never` 여야 한다. 컴파일이 여기서 깨지면 시크릿이 클라이언트로 새는 중이라는 뜻이다.
 * 에러 메시지에 새는 키 이름이 그대로 찍힌다.
 */
const _noSecretsInPublicSettings: LeakedSecrets extends never ? true : LeakedSecrets = true
void _noSecretsInPublicSettings

/** 설정 전체를 읽는다. DB에 없는 키는 기본값으로 채워 항상 완전한 객체를 돌려준다. */
export function getSettings(opts: { strict?: boolean } = {}): Settings {
  const out: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  try {
    const rows = getDb().prepare('SELECT key, value FROM settings').all() as {
      key: string
      value: string
    }[]
    for (const { key, value } of rows) {
      if (!(key in DEFAULT_SETTINGS)) continue // 쓰지 않는 키는 무시
      out[key] = parseValue(value, DEFAULT_SETTINGS[key as keyof Settings])
    }
  } catch (error) {
    if (opts.strict) throw error
    // DB 초기화 전에도 화면이 렌더되도록 기본값을 그대로 쓴다
  }
  return out as Settings
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  if (!row) return DEFAULT_SETTINGS[key]
  return parseValue(row.value, DEFAULT_SETTINGS[key]) as Settings[K]
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, JSON.stringify(value))
}

export function setSettings(patch: Partial<Settings>): void {
  const db = getDb()
  const stmt = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
  db.transaction(() => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      stmt.run(key, JSON.stringify(value))
    }
  })()
}

/** 토큰이 없으면 API 호출을 시도하지 않는다 (모의 모드 판정은 lib/env). */
export function hasToken(): boolean {
  return Boolean(getSetting('threads_access_token'))
}

/**
 * 저장값은 JSON 이지만, 손으로 DB를 고친 경우 등을 대비해
 * 파싱 실패나 타입 불일치 시 기본값으로 되돌린다.
 */
function parseValue(raw: string, fallback: unknown): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return typeof fallback === 'string' ? raw : fallback
  }
  if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : fallback
  if (typeof parsed !== typeof fallback) return fallback
  return parsed
}
