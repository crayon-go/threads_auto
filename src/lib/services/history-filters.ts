import { seoulToUtc } from '@/lib/time'

export const queryValue = (value: string | string[] | undefined) => typeof value === 'string' ? value : ''
export function pageNumber(value: string | string[] | undefined): number {
  const text = queryValue(value)
  const number = /^\d+$/.test(text) ? Number(text) : 1
  return Number.isSafeInteger(number) && number > 0 ? number : 1
}

/** Inclusive calendar dates in Korea, represented as a half-open UTC range. */
export function historyDateRange(from = '', to = ''): { from: string | null; to: string | null; error?: string } {
  const valid = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  if ((from && !valid(from)) || (to && !valid(to))) return { from: null, to: null, error: '올바른 시작일과 종료일을 입력하세요.' }
  if (from && to && from > to) return { from: null, to: null, error: '시작일이 종료일보다 늦습니다.' }
  return { from: from ? seoulToUtc(from, 0, 0).toISOString() : null, to: to ? seoulToUtc(to, 24, 0).toISOString() : null }
}

export function historyUrl(base: string, params: Record<string, string | number | null | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') query.set(key, String(value))
  return `${base}${query.size ? `?${query}` : ''}`
}
