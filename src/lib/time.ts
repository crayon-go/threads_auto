/**
 * 이 앱의 모든 스케줄 판단은 Asia/Seoul 기준이고, 저장은 UTC ISO8601로 한다.
 * 라이브러리 없이 Intl 로 처리한다.
 */

export const TZ = 'Asia/Seoul'

/**
 * SQL 안에서 '지금'을 쓸 때는 반드시 이걸 쓴다.
 *
 * SQLite 의 datetime('now') 는 'YYYY-MM-DD HH:MM:SS' 를 주는데, 이 문자열에는 타임존
 * 표시가 없어서 JS `new Date()` 가 로컬(KST)로 해석해 버린다 → 모든 시각이 9시간 과거로
 * 표시된다. 게다가 ISO('T') 와 공백 형식이 섞이면 문자열 비교 정렬이 뒤집힌다
 * ('T' > ' ' 이므로). 그래서 저장 형식을 ISO+Z 하나로 통일한다.
 */
export const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')"

/** Numeric SQL time for trusted timestamp columns; normalize compact offsets and surrounding space. */
export function sqlTime(column: 'scheduled_at' | 'published_at' | 'publish_checked_at' | 'created_at' | 'updated_at' | 'timestamp' | 'taken_at'): string {
  const value = `trim(${column})`
  return `julianday(CASE WHEN substr(${value},-5,1) IN ('+','-')
    AND substr(${value},-4) GLOB '[0-9][0-9][0-9][0-9]'
    THEN substr(${value},1,length(${value})-2)||':'||substr(${value},-2) ELSE ${value} END)`
}

/** DB 저장용 UTC ISO 문자열 (밀리초 제거) */
export function toIso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function nowIso(): string {
  return toIso(new Date())
}

/** Asia/Seoul 로컬 시각의 구성요소를 얻는다 */
export function seoulParts(d: Date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  const p: Record<string, string> = {}
  for (const { type, value } of fmt.formatToParts(d)) p[type] = value
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour === '24' ? '0' : p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    date: `${p.year}-${p.month}-${p.day}`,
  }
}

/** 'YYYY-MM-DD' (Asia/Seoul) */
export function seoulDateKey(d: Date = new Date()): string {
  return seoulParts(d).date
}

/** Asia/Seoul 기준 시각(YYYY-MM-DD HH:mm) → UTC Date */
export function seoulToUtc(dateKey: string, hour: number, minute: number): Date {
  const [y, m, d] = dateKey.split('-').map(Number)
  // KST는 DST가 없어 항상 UTC+9
  return new Date(Date.UTC(y, m - 1, d, hour - 9, minute, 0, 0))
}

/** 화면 표시용: '8월 7일 21:30' */
export function formatSeoul(iso: string | null | undefined): string {
  const d = parseDbTime(iso)
  if (!d) return '-'
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: TZ,
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

/** 화면 표시용: '3분 전' */
export function timeAgo(iso: string | null | undefined): string {
  const d = parseDbTime(iso)
  if (!d) return '-'
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000)
  if (diffSec < 60) return '방금'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}시간 전`
  return `${Math.floor(diffSec / 86400)}일 전`
}

/**
 * DB/API 시각 문자열 → Date. 항상 UTC로 해석한다.
 * 저장 형식은 ISO+Z 로 통일했지만, 예전 행이나 API 응답이 공백 구분 / Z 누락 형태로
 * 들어와도 로컬 시각으로 오해하지 않도록 여기서 흡수한다.
 */
export function parseDbTime(value: string | null | undefined): Date | null {
  if (!value) return null
  let s = value.trim()
  if (!s) return null
  if (!s.includes('T')) s = s.replace(' ', 'T')
  // 'Z' 도 '+09:00' 같은 오프셋도 없으면 UTC로 간주한다
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += 'Z'
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}
