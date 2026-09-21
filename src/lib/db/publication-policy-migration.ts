import type Database from 'better-sqlite3'

/** Do not refresh old approvals when introducing freshness tracking. */
export function addPublicationPolicyColumns(db: Database.Database): void {
  const columns = new Set((db.pragma('table_info(posts)') as { name: string }[]).map((column) => column.name))
  for (const name of ['content_checked_at', 'publish_checked_at']) {
    if (!columns.has(name)) db.exec(`ALTER TABLE posts ADD COLUMN ${name} TEXT`)
  }
}
