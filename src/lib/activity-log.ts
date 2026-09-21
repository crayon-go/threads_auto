import { getDb } from '@/lib/db'
import { SQL_NOW } from '@/lib/time'
import { sanitizeLogValue, sanitizeText } from '@/lib/redact'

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
  category = sanitizeText(category)
  message = sanitizeText(message)
  detail = detail === undefined ? undefined : sanitizeLogValue(detail)
  const prefix = `[${category}]`
  try {
    if (level === 'error') console.error(prefix, message, detail ?? '')
    else if (level === 'warn') console.warn(prefix, message, detail ?? '')
    else console.log(prefix, message, detail ?? '')
  } catch { /* Still attempt persistence if the console sink fails. */ }

  try {
    getDb()
      .prepare(
        // at 을 명시한다 — 이미 만들어진 DB 는 CREATE TABLE IF NOT EXISTS 로 DEFAULT 를
        // 고칠 수 없어서, 컬럼 기본값에 의존하면 예전 형식이 계속 들어온다.
        `INSERT INTO activity_log (at, level, category, message, detail_json)
         VALUES (${SQL_NOW}, ?, ?, ?, ?)`,
      )
      .run(level, category, message, detail === undefined ? null : JSON.stringify(detail))
  } catch {
    // Driver errors may include SQL and bound values; do not log the exception.
    try { console.error('[activity-log] DB write failed') } catch { /* Logging must not throw. */ }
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
  const rows = (level
    ? db
      .prepare('SELECT * FROM activity_log WHERE level = ? ORDER BY id DESC LIMIT ?')
      .all(level, limit)
    : db
      .prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?')
      .all(limit)) as ActivityLogRow[]
  return rows.map((row) => {
    let detail = row.detail_json
    if (detail !== null) {
      try { detail = JSON.stringify(sanitizeLogValue(JSON.parse(detail))) }
      catch { detail = sanitizeText(detail) }
    }
    return { ...row, category: sanitizeText(row.category), message: sanitizeText(row.message), detail_json: detail }
  })
}
