import type Database from 'better-sqlite3'

export function addCandidateWorkflow(db: Database.Database): void {
  const columns = new Set((db.pragma('table_info(candidate_batches)') as { name: string }[]).map(column => column.name))
  for (const [name, definition] of Object.entries({
    stage: "TEXT NOT NULL DEFAULT 'queued'", stage_started_at: 'TEXT', cancel_requested_at: 'TEXT',
    started_count: 'INTEGER NOT NULL DEFAULT 0', cancelled_count: 'INTEGER NOT NULL DEFAULT 0', dismissed_at: 'TEXT',
  })) if (!columns.has(name)) db.exec(`ALTER TABLE candidate_batches ADD COLUMN ${name} ${definition}`)
  if (!columns.has('stage')) db.exec("UPDATE candidate_batches SET stage=CASE WHEN failed>0 AND made=0 THEN 'failed' ELSE 'completed' END WHERE finished_at IS NOT NULL")
}
