import type Database from 'better-sqlite3'

export function addPostFeedback(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS post_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, content_revision INTEGER NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('topic','expression')), kind TEXT NOT NULL, note TEXT,
    original_text TEXT NOT NULL, original_point TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    UNIQUE(post_id,content_revision,scope));
    CREATE INDEX IF NOT EXISTS idx_post_feedback_post ON post_feedback(post_id,id);`)
}
