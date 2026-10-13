import type Database from 'better-sqlite3'

export function addHistoryManagement(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS candidate_batch_posts (
    batch_id INTEGER NOT NULL, post_id INTEGER NOT NULL, topic_id INTEGER NOT NULL,
    PRIMARY KEY(batch_id,post_id));
    CREATE INDEX IF NOT EXISTS idx_candidate_batch_posts_post ON candidate_batch_posts(post_id);`)
  const columns = db.pragma('table_info(post_feedback)') as { name: string }[]
  if (!columns.some(column => column.name === 'revision')) db.exec('ALTER TABLE post_feedback ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
  // Recover only explicit relationships; old deleted/reparented topics may remain unlinked.
  db.exec(`INSERT OR IGNORE INTO candidate_batch_posts(batch_id,post_id,topic_id)
      SELECT candidate_batch,id,COALESCE(topic_group,id) FROM posts WHERE candidate_batch IS NOT NULL;
    INSERT OR IGNORE INTO candidate_batch_posts(batch_id,post_id,topic_id)
      SELECT a.batch_id,a.post_id,COALESCE(p.topic_group,a.post_id) FROM ai_calls a LEFT JOIN posts p ON p.id=a.post_id
      WHERE a.batch_id IS NOT NULL AND a.post_id IS NOT NULL;
    INSERT OR IGNORE INTO candidate_batch_posts(batch_id,post_id,topic_id)
      SELECT a.batch_id,c.post_id,COALESCE(c.topic_group,c.post_id) FROM ai_calls a
      JOIN style_choices c ON c.topic_group=a.post_id
      WHERE a.batch_id IS NOT NULL AND c.post_id IS NOT NULL;`)
}
