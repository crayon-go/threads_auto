import type Database from 'better-sqlite3'

export function addHostedObjects(db: Database.Database): void {
  // Retain upload history even when bindings change or the originating draft is deleted.
  db.exec(`CREATE TABLE IF NOT EXISTS post_hosted_objects (
    object_key TEXT PRIMARY KEY,
    post_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_hosted_objects_post ON post_hosted_objects(post_id);`)
}
