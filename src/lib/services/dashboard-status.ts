import { createHash, randomUUID } from 'node:crypto'
import { getDb } from '@/lib/db'
import { backgroundActive, backgroundStatus } from './background-work'

declare global {
  var __threadsAutoDashboardInstance: string | undefined
}
const instance = globalThis.__threadsAutoDashboardInstance ??= randomUUID()

/** Only changes in active work trigger full refreshes; logs/settings/media writes do not. */
export function dashboardRevision(): string {
  const db = getDb()
  const posts = db.prepare(`SELECT id,status,content_revision,publish_requested_at,publish_started_at,generation_token
    FROM posts WHERE publish_requested_at IS NOT NULL OR status='publishing' OR generation_token IS NOT NULL ORDER BY id`).all()
  const drafts = db.prepare(`SELECT id,draft_requested_at,draft_started_at FROM incoming_replies
    WHERE draft_requested_at IS NOT NULL OR draft_started_at IS NOT NULL ORDER BY id`).all()
  const batches = db.prepare(`SELECT id,made,failed,stage,started_count,cancel_requested_at FROM candidate_batches WHERE finished_at IS NULL
    AND julianday(created_at)>=julianday('now','-30 minutes') ORDER BY id`).all()
  const calls = db.prepare(`SELECT batch_id,COUNT(*) AS total,SUM(finished_at IS NOT NULL) AS finished FROM ai_calls
    WHERE batch_id IN (SELECT id FROM candidate_batches WHERE finished_at IS NULL) GROUP BY batch_id`).all()
  return `${instance}:${createHash('sha256').update(JSON.stringify([posts,drafts,batches,calls])).digest('hex').slice(0,16)}`
}

export function dashboardStatus() {
  return { active: backgroundActive(backgroundStatus()), revision: dashboardRevision() }
}
