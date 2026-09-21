import type Database from 'better-sqlite3'

export function addStudioWorkflow(db: Database.Database): void {
  const add = (table: string, columns: Record<string, string>) => {
    const existing = new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name))
    for (const [name, type] of Object.entries(columns)) if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
  }
  add('media_assets', { import_key: 'TEXT' })
  add('studio_jobs', { run_token: 'TEXT', request_key: 'TEXT', request_fingerprint: 'TEXT', source_sha256: 'TEXT',
    retry_of: 'INTEGER REFERENCES studio_jobs(id) ON DELETE SET NULL' })
  add('studio_images', { sha256: 'TEXT' })
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_media_import_key ON media_assets(import_key) WHERE import_key IS NOT NULL')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_request_key ON studio_jobs(request_key) WHERE request_key IS NOT NULL')
}
