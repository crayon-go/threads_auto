import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { addHistoryManagement } from '../src/lib/db/history-management-migration'

it('backfills only known batch relationships and preserves feedback during repeat migration', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE posts(id INTEGER PRIMARY KEY,candidate_batch INTEGER,topic_group INTEGER);
      CREATE TABLE ai_calls(batch_id INTEGER,post_id INTEGER);
      CREATE TABLE style_choices(post_id INTEGER,topic_group INTEGER);
      CREATE TABLE post_feedback(id INTEGER PRIMARY KEY,note TEXT);
      INSERT INTO posts VALUES (10,1,10),(11,1,10),(12,NULL,NULL);
      INSERT INTO ai_calls VALUES (1,10),(2,99);
      INSERT INTO style_choices VALUES (12,10),(13,22);
      INSERT INTO post_feedback VALUES (1,'보존할 의견');`)
    addHistoryManagement(db); addHistoryManagement(db)
    expect(db.prepare('SELECT * FROM candidate_batch_posts ORDER BY batch_id,post_id').all()).toEqual([
      { batch_id: 1, post_id: 10, topic_id: 10 }, { batch_id: 1, post_id: 11, topic_id: 10 },
      { batch_id: 1, post_id: 12, topic_id: 10 }, { batch_id: 2, post_id: 99, topic_id: 99 },
    ])
    expect(db.prepare('SELECT * FROM post_feedback').get()).toEqual({ id: 1, note: '보존할 의견', revision: 0 })
  } finally { db.close() }
})
