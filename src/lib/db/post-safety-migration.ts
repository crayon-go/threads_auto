import type Database from 'better-sqlite3'

/** Additive only: never rewrite existing content, approval or scheduling decisions. */
export function addPostSafetyColumns(db: Database.Database): void {
  const existing = new Set((db.pragma('table_info(posts)') as { name: string }[]).map((column) => column.name))
  const columns = {
    content_revision: 'INTEGER NOT NULL DEFAULT 0',
    generation_token: 'TEXT',
    generation_started_at: 'TEXT',
    container_fingerprint: 'TEXT',
    publication_uncertain: 'INTEGER NOT NULL DEFAULT 0',
  }
  for (const [name, declaration] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE posts ADD COLUMN ${name} ${declaration}`)
  }
}
