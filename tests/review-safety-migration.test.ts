import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { addReviewSafety } from '../src/lib/db/review-safety-migration'
import { addHostedObjects } from '../src/lib/db/hosted-objects-migration'
import { addReplySync } from '../src/lib/db/reply-sync-migration'

it('adds review safety idempotently without interpreting legacy inspection as dispatch', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE posts(id INTEGER PRIMARY KEY, text TEXT, status TEXT, publish_checked_at TEXT);
      INSERT INTO posts VALUES(1,'Legacy body','approved','2026-01-15T12:00:00Z')`)
    addReviewSafety(db)
    addReviewSafety(db)
    expect(db.prepare('SELECT * FROM posts').get()).toEqual({ id: 1, text: 'Legacy body', status: 'approved',
      publish_checked_at: '2026-01-15T12:00:00Z', publish_dispatched_at: null })
    db.prepare('INSERT INTO compose_requests VALUES (?,?,?,?)').run('synthetic-key','fingerprint',1,'2026-01-15T12:00:00Z')
    db.exec('DELETE FROM posts WHERE id=1')
    expect(db.prepare('SELECT COUNT(*) AS n FROM compose_requests').get()).toEqual({ n: 1 })
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { db.close() }
})

it('adds durable upload history idempotently and preserves it after draft deletion', () => {
  const db = new Database(':memory:')
  try {
    db.exec("CREATE TABLE posts(id INTEGER PRIMARY KEY, text TEXT); INSERT INTO posts VALUES(1,'Unchanged')")
    addHostedObjects(db)
    addHostedObjects(db)
    expect(db.prepare('SELECT * FROM posts').get()).toEqual({ id: 1, text: 'Unchanged' })
    db.prepare('INSERT INTO post_hosted_objects VALUES (?,?,?)').run('synthetic-key', 1, '2026-01-15T12:00:00Z')
    db.exec('DELETE FROM posts WHERE id=1')
    expect(db.prepare('SELECT COUNT(*) AS n FROM post_hosted_objects').get()).toEqual({ n: 1 })
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { db.close() }
})

it('adds reply checkpoints without guessing completeness of existing comments', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys=ON')
    db.exec("CREATE TABLE posts(id INTEGER PRIMARY KEY, text TEXT); INSERT INTO posts VALUES(1,'Existing parent')")
    addReplySync(db)
    addReplySync(db)
    expect(db.prepare('SELECT * FROM posts').all()).toEqual([{ id: 1, text: 'Existing parent' }])
    expect(db.prepare('SELECT * FROM reply_sync_state').all()).toEqual([])
    db.prepare('INSERT INTO reply_sync_state(post_id,media_id,credential_fingerprint) VALUES (?,?,?)').run(1, '100', 'synthetic')
    expect(db.prepare('SELECT status,next_cursor,pages_read,seen_cursors FROM reply_sync_state').get())
      .toEqual({ status: 'pending', next_cursor: null, pages_read: 0, seen_cursors: '[]' })
    db.exec('DELETE FROM posts WHERE id=1')
    expect(db.prepare('SELECT * FROM reply_sync_state').all()).toEqual([])
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { db.close() }
})
