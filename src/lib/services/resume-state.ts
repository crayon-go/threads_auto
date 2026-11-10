/**
 * 서버를 껐다 켜도 이어서 할 일 — 메모리에만 있던 작업의 목록을 DB(work_state)에 적어 둔다 (2026-11-10 사용자:
 * "개선하면서 서버를 껐다 켜야 하는데, 그래도 작업이 이어서 진행되게").
 * 쓰는 곳: 사진 변형 대기열, 사진 일괄 검사, 쿠팡 수동 작업. 켜질 때 boot-resume.ts 가 읽어 다시 시작한다.
 */
import { getDb } from '@/lib/db'

export function saveResume(key: string, value: unknown): void {
  getDb().prepare('INSERT INTO work_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(`resume:${key}`, JSON.stringify(value))
}

export function loadResume<T>(key: string): T | null {
  const row = getDb().prepare('SELECT value FROM work_state WHERE key=?').get(`resume:${key}`) as { value: string } | undefined
  if (!row) return null
  try {
    return JSON.parse(row.value) as T
  } catch {
    return null
  }
}

export function clearResume(key: string): void {
  getDb().prepare('DELETE FROM work_state WHERE key=?').run(`resume:${key}`)
}
