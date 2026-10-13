import type Database from 'better-sqlite3'

export function addTopicReadiness(db: Database.Database): void {
  const columns = db.pragma('table_info(posts)') as { name: string }[]
  if (!columns.some(column => column.name === 'candidate_ready')) db.exec('ALTER TABLE posts ADD COLUMN candidate_ready INTEGER NOT NULL DEFAULT 1')
}
