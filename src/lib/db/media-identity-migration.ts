import type Database from 'better-sqlite3'

export function addMediaIdentity(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS media_variants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES media_assets(id),
    source_sha256 TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
  )`)
  const add = (table: string, columns: Record<string, string>) => {
    const existing = new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name))
    for (const [name, type] of Object.entries(columns)) if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
  }
  add('media_assets', { source_sha256: 'TEXT', active_variant_id: 'INTEGER REFERENCES media_variants(id)',
    variation_token: 'TEXT', variation_started_at: 'TEXT', deleted_at: 'TEXT' })
  add('post_media', { asset_id: 'INTEGER REFERENCES media_assets(id)', variant_id: 'INTEGER REFERENCES media_variants(id)',
    source_sha256: 'TEXT', media_sha256: 'TEXT' })
  // Exact persisted paths are evidence; matching basenames or guessing old variants is not.
  db.exec(`UPDATE post_media SET asset_id=(SELECT id FROM media_assets WHERE path=post_media.local_path)
    WHERE asset_id IS NULL`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_post_media_asset ON post_media(asset_id)')
}
