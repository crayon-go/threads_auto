import type Database from 'better-sqlite3'

export function addReviewSafety(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(posts)').all() as { name: string }[]
  if (!columns.some((column) => column.name === 'publish_dispatched_at')) {
    // Never infer dispatch time from the queue's inspection timestamp.
    db.exec('ALTER TABLE posts ADD COLUMN publish_dispatched_at TEXT')
  }
  // No foreign key: deletion must not make an old composition request reusable.
  db.exec(`CREATE TABLE IF NOT EXISTS compose_requests (
    request_key TEXT PRIMARY KEY,
    request_fingerprint TEXT NOT NULL,
    post_id INTEGER NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`)
}
