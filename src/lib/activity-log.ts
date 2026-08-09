import { getDb } from '@/lib/db'
import { SQL_NOW } from '@/lib/time'

export type LogLevel = 'info' | 'warn' | 'error'

export type ActivityLogRow = {
  id: number
  at: string
  level: LogLevel
  category: string
  message: string
  detail_json: string | null
}

/**
 * DB 활동 로그. 콘솔에도 같이 남긴다 (터미널로 운영 상황을 보게 되므로).
 * 로그 실패가 본 로직을 죽이면 안 되므로 삼켜서 처리한다.
 */
export function log(
  level: LogLevel,
  category: string,
  message: string,
  detail?: unknown,
): void {
  const prefix = `[${category}]`
  if (level === 'error') console.error(prefix, message, detail ?? '')
  else if (level === 'warn') console.warn(prefix, message, detail ?? '')
  else console.log(prefix, message, detail ?? '')

  try {
    getDb()
      .prepare(
        // at 을 명시한다 — 이미 만들어진 DB 는 CREATE TABLE IF NOT EXISTS 로 DEFAULT 를
        // 고칠 수 없어서, 컬럼 기본값에 의존하면 예전 형식이 계속 들어온다.
        `INSERT INTO activity_log (at, level, category, message, detail_json)
         VALUES (${SQL_NOW}, ?, ?, ?, ?)`,
      )
      .run(level, category, message, detail === undefined ? null : safeStringify(detail))
  } catch (err) {
    console.error('[activity-log] DB 기록 실패', err)
  }
}

export const logInfo = (category: string, message: string, detail?: unknown) =>
  log('info', category, message, detail)
export const logWarn = (category: string, message: string, detail?: unknown) =>
  log('warn', category, message, detail)
export const logError = (category: string, message: string, detail?: unknown) =>
  log('error', category, message, detail)

export function recentLogs(limit = 50, level?: LogLevel): ActivityLogRow[] {
  const db = getDb()
  if (level) {
    return db
      .prepare('SELECT * FROM activity_log WHERE level = ? ORDER BY id DESC LIMIT ?')
      .all(level, limit) as ActivityLogRow[]
  }
  return db
    .prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?')
    .all(limit) as ActivityLogRow[]
}

function safeStringify(value: unknown): string {
  try {
    if (value instanceof Error) {
      return JSON.stringify({ name: value.name, message: value.message, stack: value.stack })
    }
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
