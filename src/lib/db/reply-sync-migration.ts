import type Database from 'better-sqlite3'

export function addReplySync(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS reply_sync_state (
    post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
    media_id TEXT NOT NULL,
    credential_fingerprint TEXT NOT NULL,
    next_cursor TEXT,
    seen_cursors TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','complete','blocked')),
    pages_read INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    last_checked_at TEXT,
    last_completed_at TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_reply_sync_status ON reply_sync_state(status,last_checked_at);`)
}
