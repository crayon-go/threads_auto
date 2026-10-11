import { randomUUID } from 'node:crypto'
import { getDb } from '@/lib/db'
import { backgroundActive, backgroundStatus } from './background-work'

declare global {
  var __threadsAutoDashboardInstance: string | undefined
}
const instance = globalThis.__threadsAutoDashboardInstance ??= randomUUID()

/** Includes writes on this connection and commits made by other SQLite connections. */
export function dashboardRevision(): string {
  const db = getDb()
  const { changes } = db.prepare('SELECT total_changes() AS changes').get() as { changes: number }
  const version = db.pragma('data_version', { simple: true })
  return `${instance}:${changes}:${version}`
}

export function dashboardStatus() {
  return { active: backgroundActive(backgroundStatus()), revision: dashboardRevision() }
}
