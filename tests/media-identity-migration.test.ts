import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from './setup'
import { addMediaIdentity } from '../src/lib/db/media-identity-migration'

const sourceHash = createHash('sha256').update('synthetic source').digest('hex')
const variantHash = createHash('sha256').update('synthetic variant').digest('hex')

it('migration 14 links only exact legacy source paths, never guesses variants, and retains history and asset ownership FKs', () => {
  const legacy = new Database(':memory:')
  try {
    legacy.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE posts(id INTEGER PRIMARY KEY, status TEXT, text TEXT, published_at TEXT);
      CREATE TABLE media_assets(id INTEGER PRIMARY KEY, filename TEXT, path TEXT UNIQUE, status TEXT,
        used_by_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL, note TEXT);
      CREATE TABLE post_media(id INTEGER PRIMARY KEY, post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
        kind TEXT, local_path TEXT, generated_path TEXT, alt_text TEXT, r2_key TEXT, r2_url TEXT, position INTEGER);
      INSERT INTO posts VALUES (1,'published','Posted caption','2025-12-01T10:00:00Z'),
        (2,'approved','Approved caption',NULL);
      INSERT INTO media_assets VALUES
        (10,'same.png','/synthetic/inbox/same.png','used',1,'Keep used history'),
        (20,'same.png','/synthetic/inbox_person/same.png','reserved',2,'Keep reservation');
      INSERT INTO post_media VALUES
        (1,1,'image','/synthetic/inbox/same.png','/synthetic/generated/same.png','Posted alt','posted-key','posted-url',0),
        (2,2,'image','/synthetic/inbox_person/same.png','/synthetic/generated/same.png','Draft alt','draft-key','draft-url',0),
        (3,2,'image','/synthetic/elsewhere/same.png','/synthetic/generated/same.png','Unmatched alt',NULL,NULL,1);`)
    const posts = legacy.prepare('SELECT * FROM posts ORDER BY id').all()
    const assets = legacy.prepare('SELECT * FROM media_assets ORDER BY id').all()
    const media = legacy.prepare('SELECT * FROM post_media ORDER BY id').all()
    legacy.transaction(() => addMediaIdentity(legacy)).immediate()
    expect(legacy.prepare('SELECT * FROM posts ORDER BY id').all()).toEqual(posts)
    expect(legacy.prepare('SELECT * FROM media_assets ORDER BY id').all()).toEqual(assets.map((row) => ({
      ...(row as object), source_sha256: null, active_variant_id: null,
      variation_token: null, variation_started_at: null, deleted_at: null,
    })))
    expect(legacy.prepare('SELECT * FROM post_media ORDER BY id').all()).toEqual(media.map((row, i) => ({
      ...(row as object), asset_id: [10, 20, null][i], variant_id: null, source_sha256: null, media_sha256: null,
    })))
    expect(legacy.prepare('SELECT * FROM media_variants').all()).toEqual([])
    const migrated = legacy.prepare('SELECT * FROM post_media ORDER BY id').all()
    addMediaIdentity(legacy)
    expect(legacy.prepare('SELECT * FROM post_media ORDER BY id').all()).toEqual(migrated)
    expect(legacy.pragma('foreign_key_list(media_assets)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'used_by_post_id', table: 'posts', on_delete: 'SET NULL' }),
      expect.objectContaining({ from: 'active_variant_id', table: 'media_variants' }),
    ]))
    expect(() => legacy.prepare('DELETE FROM media_assets WHERE id=10').run()).toThrow(/FOREIGN KEY/)
    expect(legacy.prepare('SELECT * FROM posts ORDER BY id').all()).toEqual(posts)
    legacy.prepare('DELETE FROM posts WHERE id=2').run()
    expect(legacy.prepare('SELECT status,used_by_post_id FROM media_assets WHERE id=20').get())
      .toEqual({ status: 'reserved', used_by_post_id: null })
    expect(legacy.prepare('SELECT * FROM post_media').all()).toEqual([migrated[0]])
    expect(legacy.pragma('foreign_key_check')).toEqual([])
  } finally {
    legacy.close()
  }
})

it('fresh actual schema enforces the identity FKs and migration reruns preserve all existing business data', () => {
  // setup.ts already loaded the checked-in schema into this guarded in-memory DB.
  db.exec(`INSERT INTO posts(id,type,status,text,media_type,threads_media_id,published_at,content_revision)
      VALUES (1,'post','published','Historical caption','IMAGE','remote-id','2025-12-01T10:00:00Z',7);
    INSERT INTO media_assets(id,filename,path,kind,status,used_by_post_id,note,screen_state,deleted_at)
      VALUES (10,'same.png','/synthetic/inbox/same.png','image','used',1,'Human note','passed','2026-01-01T00:00:00Z');`)
  db.prepare('INSERT INTO media_variants(id,asset_id,source_sha256,sha256,path) VALUES (100,10,?,?,?)')
    .run(sourceHash, variantHash, '/synthetic/generated/immutable.png')
  db.prepare('UPDATE media_assets SET source_sha256=?,active_variant_id=100 WHERE id=10').run(sourceHash)
  db.prepare(`INSERT INTO post_media(post_id,kind,local_path,generated_path,asset_id,variant_id,source_sha256,
    media_sha256,alt_text,r2_key,r2_url) VALUES (1,'image',?,?,10,100,?,?,'Historical alt','key','url')`)
    .run('/synthetic/inbox/same.png', '/synthetic/generated/immutable.png', sourceHash, variantHash)
  const tables = ['posts', 'media_assets', 'media_variants', 'post_media', 'settings', 'personas']
  const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())
  // These checks run before migration, so ALTER TABLE cannot mask a missing fresh-schema FK.
  expect(() => db.prepare('UPDATE post_media SET asset_id=999').run()).toThrow(/FOREIGN KEY/)
  expect(() => db.prepare('UPDATE post_media SET variant_id=999').run()).toThrow(/FOREIGN KEY/)
  expect(() => db.prepare('UPDATE media_assets SET active_variant_id=999').run()).toThrow(/FOREIGN KEY/)
  expect(() => db.prepare('UPDATE media_variants SET asset_id=999').run()).toThrow(/FOREIGN KEY/)
  expect(() => db.prepare('DELETE FROM media_variants WHERE id=100').run()).toThrow(/FOREIGN KEY/)
  expect(() => db.prepare('DELETE FROM media_assets WHERE id=10').run()).toThrow(/FOREIGN KEY/)
  db.transaction(() => addMediaIdentity(db)).immediate()
  addMediaIdentity(db)
  expect(tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
  expect(db.pragma('foreign_key_check')).toEqual([])
})
