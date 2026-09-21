import type Database from 'better-sqlite3'

export function addRequestReceipts(db: Database.Database): void {
  const has = (table: string, name: string) => (db.pragma(`table_info(${table})`) as { name: string }[]).some((column) => column.name === name)
  if (!has('media_assets', 'import_fingerprint')) db.exec('ALTER TABLE media_assets ADD COLUMN import_fingerprint TEXT')
  if (!has('studio_jobs', 'delete_started_at')) db.exec('ALTER TABLE studio_jobs ADD COLUMN delete_started_at TEXT')
  db.exec(`CREATE TABLE IF NOT EXISTS studio_requests (
    request_key TEXT PRIMARY KEY, request_fingerprint TEXT, job_id INTEGER NOT NULL, deleted_at TEXT
  )`)
  // Receipt identity survives deletion of the job it originally created.
  db.exec(`INSERT OR IGNORE INTO studio_requests(request_key,request_fingerprint,job_id)
    SELECT request_key,request_fingerprint,id FROM studio_jobs WHERE request_key IS NOT NULL`)
}
