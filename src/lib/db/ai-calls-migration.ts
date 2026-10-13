import type Database from 'better-sqlite3'

export function addAiCalls(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ai_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, post_id INTEGER, task TEXT NOT NULL,
    model TEXT NOT NULL, response_model TEXT, status TEXT NOT NULL DEFAULT 'running',
    started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, error TEXT);
    CREATE INDEX IF NOT EXISTS idx_ai_calls_batch ON ai_calls(batch_id,id);`)
}
