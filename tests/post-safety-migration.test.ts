import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { addPostSafetyColumns } from '../src/lib/db/post-safety-migration'
import { addPublicationPolicyColumns } from '../src/lib/db/publication-policy-migration'

it('adds safety fields idempotently without changing existing post decisions', () => {
  const legacy = new Database(':memory:')
  try {
    legacy.exec(`CREATE TABLE posts (id INTEGER PRIMARY KEY, text TEXT, status TEXT, scheduled_at TEXT);
      INSERT INTO posts VALUES (1, 'Existing content', 'approved', '2026-01-01T10:00:00Z');`)
    legacy.transaction(() => addPostSafetyColumns(legacy))()
    addPostSafetyColumns(legacy)
    expect(legacy.prepare('SELECT * FROM posts').get()).toEqual({
      id: 1, text: 'Existing content', status: 'approved', scheduled_at: '2026-01-01T10:00:00Z',
      content_revision: 0, generation_token: null, generation_started_at: null,
      container_fingerprint: null, publication_uncertain: 0,
    })
  } finally {
    legacy.close()
  }
})

it('migration 13 leaves legacy freshness NULL and preserves decisions and timestamps on rerun', () => {
  const legacy = new Database(':memory:')
  try {
    legacy.exec(`CREATE TABLE posts (
      id INTEGER PRIMARY KEY, text TEXT, status TEXT, scheduled_at TEXT, created_at TEXT, updated_at TEXT
    );
    INSERT INTO posts VALUES
      (1, 'Old approval', 'approved', NULL, '2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'),
      (2, '', 'draft', '2026-01-15T12:00:00Z', '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z');`)
    addPostSafetyColumns(legacy)
    const before = legacy.prepare('SELECT * FROM posts ORDER BY id').all()
    legacy.transaction(() => addPublicationPolicyColumns(legacy))()
    expect(legacy.prepare('SELECT * FROM posts ORDER BY id').all()).toEqual(
      before.map((row) => ({ ...(row as object), content_checked_at: null, publish_checked_at: null })),
    )
    legacy.prepare('UPDATE posts SET content_checked_at=?, publish_checked_at=? WHERE id=1')
      .run('2026-01-15T12:00:00Z', '2026-01-15T12:01:00Z')
    const stamped = legacy.prepare('SELECT * FROM posts ORDER BY id').all()
    addPublicationPolicyColumns(legacy)
    expect(legacy.prepare('SELECT * FROM posts ORDER BY id').all()).toEqual(stamped)
    expect(legacy.prepare('SELECT content_checked_at, publish_checked_at FROM posts WHERE id=2').get())
      .toEqual({ content_checked_at: null, publish_checked_at: null })
  } finally {
    legacy.close()
  }
})
