import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addStudioWorkflow } from '../src/lib/db/studio-workflow-migration'
import { addRequestReceipts } from '../src/lib/db/request-receipts-migration'
import { db } from './setup'

let legacy: Database.Database

beforeEach(() => {
  legacy = new Database(':memory:')
  legacy.pragma('foreign_keys = ON')
  legacy.exec(`
    CREATE TABLE media_assets (
      id INTEGER PRIMARY KEY, filename TEXT NOT NULL, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'inbox', source_sha256 TEXT, deleted_at TEXT, note TEXT
    );
    CREATE INDEX idx_media_status ON media_assets(status);
    CREATE TABLE studio_jobs (
      id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued', source_path TEXT NOT NULL,
      source_name TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL, quality TEXT NOT NULL DEFAULT 'high',
      count INTEGER NOT NULL DEFAULT 1, out_dir TEXT NOT NULL, error TEXT, input_tokens INTEGER,
      output_tokens INTEGER, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
    );
    CREATE INDEX idx_studio_jobs_status ON studio_jobs(status);
    CREATE TABLE studio_images (
      id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES studio_jobs(id) ON DELETE CASCADE,
      path TEXT NOT NULL UNIQUE, bytes INTEGER, position INTEGER NOT NULL DEFAULT 0,
      sent_asset_id INTEGER REFERENCES media_assets(id) ON DELETE SET NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX idx_studio_images_job ON studio_images(job_id);
    INSERT INTO media_assets VALUES
      (1,'sent.png','/synthetic/media/inbox/sent.png','image','used','old source hash','archived','human note'),
      (2,'other.png','/synthetic/media/inbox/other.png','image','inbox',NULL,NULL,NULL);
    INSERT INTO studio_jobs VALUES
      (1,'done','/synthetic/source.png','source.png','saved prompt','saved model','high',4,
        '/synthetic/results/1',NULL,120,2000,'created','started','finished'),
      (2,'failed','/synthetic/source-2.png','source-2.png','failed prompt','saved model','medium',2,
        '/synthetic/results/2','original failure',70,900,'created-2','started-2','finished-2'),
      (3,'running','/synthetic/source-3.png','source-3.png','running prompt','saved model','low',1,
        '/synthetic/results/3',NULL,NULL,NULL,'created-3','started-3',NULL);
    INSERT INTO studio_images VALUES
      (1,1,'/synthetic/results/1/a.png',123,0,1,'image created'),
      (2,1,'/synthetic/results/1/b.png',456,1,NULL,'image created');
  `)
})

afterEach(() => { legacy.close() })

function rows(table: string) {
  return legacy.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[]
}

describe('schema 15 Studio workflow migration', () => {
  it('keeps schema 16 request receipts after job deletion without guessing old import fingerprints', () => {
    addStudioWorkflow(legacy)
    legacy.exec("UPDATE studio_jobs SET request_key='existing-request',request_fingerprint='existing-payload' WHERE id=2")
    const jobs = rows('studio_jobs')
    addRequestReceipts(legacy)
    addRequestReceipts(legacy)
    expect(rows('studio_jobs')).toEqual(jobs.map((row) => ({ ...row, delete_started_at: null })))
    expect(rows('media_assets').every((row) => row.import_fingerprint === null)).toBe(true)
    expect(legacy.prepare('SELECT * FROM studio_requests').all()).toEqual([
      { request_key: 'existing-request', request_fingerprint: 'existing-payload', job_id: 2, deleted_at: null },
    ])
    legacy.exec("UPDATE studio_requests SET deleted_at='deleted' WHERE job_id=2; DELETE FROM studio_jobs WHERE id=2")
    addRequestReceipts(legacy)
    expect(legacy.prepare('SELECT * FROM studio_requests').get()).toEqual({
      request_key: 'existing-request', request_fingerprint: 'existing-payload', job_id: 2, deleted_at: 'deleted',
    })
    expect(legacy.pragma('foreign_key_check')).toEqual([])
  })

  it('adds nullable fields without inferring hashes, re-running jobs, or altering existing history; runs twice', () => {
    const assets = rows('media_assets')
    const jobs = rows('studio_jobs')
    const images = rows('studio_images')
    legacy.transaction(() => addStudioWorkflow(legacy))()
    expect(rows('media_assets')).toEqual(assets.map((row) => ({ ...row, import_key: null })))
    expect(rows('studio_jobs')).toEqual(jobs.map((row) => ({ ...row,
      run_token: null, request_key: null, request_fingerprint: null, source_sha256: null, retry_of: null,
    })))
    expect(rows('studio_images')).toEqual(images.map((row) => ({ ...row, sha256: null })))
    for (const [table, columns] of Object.entries({
      media_assets: ['import_key'],
      studio_jobs: ['run_token', 'request_key', 'request_fingerprint', 'source_sha256', 'retry_of'],
      studio_images: ['sha256'],
    })) {
      const info = legacy.pragma(`table_info(${table})`) as { name: string; notnull: number; dflt_value: unknown }[]
      for (const column of columns) expect(info.find((c) => c.name === column)).toMatchObject({ notnull: 0, dflt_value: null })
    }
    legacy.exec(`UPDATE media_assets SET import_key='saved-upload' WHERE id=1;
      UPDATE studio_jobs SET run_token='owned',request_key='saved-request',request_fingerprint='fingerprint',
        source_sha256='verified source',retry_of=2 WHERE id=1;
      UPDATE studio_images SET sha256='verified image' WHERE id=1;`)
    const populated = ['media_assets', 'studio_jobs', 'studio_images'].map(rows)
    const schema = legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()
    legacy.transaction(() => addStudioWorkflow(legacy))()
    expect(['media_assets', 'studio_jobs', 'studio_images'].map(rows)).toEqual(populated)
    expect(legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()).toEqual(schema)
    expect(legacy.pragma('foreign_key_check')).toEqual([])
  })

  it('creates both complete partial unique indexes and preserves every existing index', () => {
    const existing = legacy.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' ORDER BY name").all()
    addStudioWorkflow(legacy)
    addStudioWorkflow(legacy)
    const indexes = legacy.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' ORDER BY name").all()
    expect(indexes).toHaveLength(existing.length + 2)
    expect(indexes).toEqual(expect.arrayContaining(existing))
    for (const [table, name, column] of [
      ['media_assets', 'idx_media_import_key', 'import_key'],
      ['studio_jobs', 'idx_studio_request_key', 'request_key'],
    ]) {
      expect(legacy.pragma(`index_list(${table})`)).toEqual(expect.arrayContaining([
        expect.objectContaining({ name, unique: 1, partial: 1 }),
      ]))
      expect(legacy.pragma(`index_info(${name})`)).toEqual([expect.objectContaining({ name: column, seqno: 0 })])
      expect(legacy.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name)).toEqual({
        sql: `CREATE UNIQUE INDEX ${name} ON ${table}(${column}) WHERE ${column} IS NOT NULL`,
      })
    }
  })

  it.each(['media_assets', 'studio_jobs'])('allows multiple NULL keys but rejects duplicate non-NULL keys in %s', (table) => {
    addStudioWorkflow(legacy)
    addStudioWorkflow(legacy)
    const column = table === 'media_assets' ? 'import_key' : 'request_key'
    expect(legacy.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IS NULL`).get()).toEqual({ n: table === 'media_assets' ? 2 : 3 })
    legacy.prepare(`UPDATE ${table} SET ${column}='same-key' WHERE id=1`).run()
    const before = rows(table)
    expect(() => legacy.prepare(`UPDATE ${table} SET ${column}='same-key' WHERE id=2`).run()).toThrow(/UNIQUE constraint failed/)
    expect(rows(table)).toEqual(before)
    legacy.prepare(`UPDATE ${table} SET ${column}='different-key' WHERE id=2`).run()
    legacy.prepare(`UPDATE ${table} SET ${column}=NULL`).run()
    expect(legacy.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IS NULL`).get()).toEqual({ n: before.length })
  })

  it('keeps upload and job key namespaces independent and retry lineage nullable with a real foreign key', () => {
    addStudioWorkflow(legacy)
    legacy.exec(`UPDATE media_assets SET import_key='same-key' WHERE id=1;
      UPDATE studio_jobs SET request_key='same-key',retry_of=2 WHERE id=1;`)
    expect(legacy.pragma('foreign_key_list(studio_jobs)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: 'studio_jobs', from: 'retry_of', to: 'id', on_delete: 'SET NULL' }),
    ]))
    expect(() => legacy.exec('UPDATE studio_jobs SET retry_of=999 WHERE id=1')).toThrow(/FOREIGN KEY constraint failed/)
    const before = rows('studio_jobs')[0]
    legacy.exec('DELETE FROM studio_jobs WHERE id=2')
    expect(rows('studio_jobs')[0]).toEqual({ ...before, retry_of: null })
    expect(rows('studio_images')).toHaveLength(2)
  })

  it('is also idempotent against the complete fresh schema, including its inline unique keys', () => {
    addStudioWorkflow(db)
    const schema = db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()
    addStudioWorkflow(db)
    expect(db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()).toEqual(schema)
    db.exec(`INSERT INTO media_assets(filename,path,kind,import_key) VALUES ('a.png','/synthetic/a.png','image','key');
      INSERT INTO studio_jobs(source_path,source_name,prompt,model,out_dir,request_key)
        VALUES ('/synthetic/source.png','source.png','prompt','model','/synthetic/output','key');`)
    expect(() => db.exec(`INSERT INTO media_assets(filename,path,kind,import_key)
      VALUES ('b.png','/synthetic/b.png','image','key')`)).toThrow(/UNIQUE constraint failed/)
    expect(() => db.exec(`INSERT INTO studio_jobs(source_path,source_name,prompt,model,out_dir,request_key)
      VALUES ('/synthetic/other.png','other.png','prompt','model','/synthetic/other-output','key')`)).toThrow(/UNIQUE constraint failed/)
  })
})
