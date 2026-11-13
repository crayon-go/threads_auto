import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

// 진짜 파일을 옮겨 본다 — 프로젝트의 media 가 아니라 임시 폴더를 media 뿌리로 쓴다
const ROOT = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return mkdtempSync(require('node:path').join(tmpdir(), 'threads-media-folders-'))
})
vi.unmock('node:fs/promises')
vi.unmock('@/lib/services/media-folders')
vi.mock('@/lib/media/file-hash', () => import('../src/lib/media/file-hash'))
vi.mock('@/lib/media/paths', async () => {
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(ROOT)
  const actual = await import('../src/lib/media/paths')
  cwd.mockRestore()
  return actual
})

const { organizeAsset, organizeMediaFolders } = await import('@/lib/services/media-folders')
const M = (...p: string[]) => path.join(ROOT, 'media', ...p)
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }))

let seq = 0
function photo(folder: 'inbox' | 'inbox_person', opts: { post?: 'published' | 'approved' } = {}) {
  const n = ++seq
  const src = M(folder, `photo-${n}.jpg`)
  const variant = M('generated', `asset-${n}-legacy.jpg`)
  fs.mkdirSync(path.dirname(src), { recursive: true })
  fs.mkdirSync(path.dirname(variant), { recursive: true })
  fs.writeFileSync(src, `source-${n}`)
  fs.writeFileSync(variant, `variant-${n}`)
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, bytes, status, subject, source_sha256)
    VALUES (?, ?, 'image', 1, 'inbox', ?, ?)`).run(`photo-${n}.jpg`, src, folder === 'inbox' ? 'scene' : 'person', sha(`source-${n}`)).lastInsertRowid)
  const vid = Number(db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path, created_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`)
    .run(id, sha(`source-${n}`), sha(`variant-${n}`), variant).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(vid, id)
  let postId: number | null = null
  if (opts.post) {
    postId = Number(db.prepare(`INSERT INTO posts (type, status, text, media_type) VALUES ('post', ?, '글', 'IMAGE')`).run(opts.post).lastInsertRowid)
    db.prepare(`INSERT INTO post_media (post_id, kind, local_path, generated_path, position, asset_id, variant_id) VALUES (?, 'image', ?, ?, 0, ?, ?)`)
      .run(postId, src, variant, id, vid)
  }
  return { id, vid, src, variant, postId, n }
}
const assetPath = (id: number) => (db.prepare('SELECT path FROM media_assets WHERE id=?').get(id) as { path: string }).path
const variantPath = (id: number) => (db.prepare('SELECT path FROM media_variants WHERE id=?').get(id) as { path: string }).path

describe('사진 폴더 정리', () => {
  it('moves a varied original to origin/<folder> and its old variant to generated/<folder>, with every DB path', async () => {
    const p = photo('inbox', { post: 'published' })
    expect(await organizeAsset(p.id)).toBe('moved')
    expect(assetPath(p.id)).toBe(M('origin', 'inbox', `photo-${p.n}.jpg`))
    expect(variantPath(p.vid)).toBe(M('generated', 'inbox', `asset-${p.n}-legacy.jpg`))
    expect(fs.readFileSync(M('origin', 'inbox', `photo-${p.n}.jpg`), 'utf8')).toBe(`source-${p.n}`)
    expect(fs.existsSync(p.src)).toBe(false)
    expect(fs.existsSync(p.variant)).toBe(false)
    // 올라간 글의 첨부 기록도 새 경로로
    expect(db.prepare('SELECT local_path, generated_path FROM post_media WHERE post_id=?').get(p.postId))
      .toEqual({ local_path: assetPath(p.id), generated_path: variantPath(p.vid) })
    expect(await organizeAsset(p.id)).toBe('nothing')
  })

  it('keeps person photos in the inbox_person folders', async () => {
    const p = photo('inbox_person')
    await organizeMediaFolders()
    expect(assetPath(p.id)).toBe(M('origin', 'inbox_person', `photo-${p.n}.jpg`))
    expect(variantPath(p.vid)).toBe(M('generated', 'inbox_person', `asset-${p.n}-legacy.jpg`))
  })

  it('does not move a photo attached to a post that has not gone up yet, or one being worked on', async () => {
    const open = photo('inbox', { post: 'approved' })
    expect(await organizeAsset(open.id)).toBe('skipped')
    expect(assetPath(open.id)).toBe(open.src)
    expect(fs.existsSync(open.src)).toBe(true)
    // 글이 올라가면 다음 정리에서 옮긴다
    db.prepare("UPDATE posts SET status='published' WHERE id=?").run(open.postId)
    expect(await organizeAsset(open.id)).toBe('moved')

    const busy = photo('inbox')
    db.prepare("UPDATE media_assets SET variation_token='other', variation_started_at='2026-01-15T12:00:00Z' WHERE id=?").run(busy.id)
    expect(await organizeAsset(busy.id)).toBe('skipped')
    expect(fs.existsSync(busy.src)).toBe(true)
  })

  it('finds a file that was moved right before the server stopped and fixes only the DB', async () => {
    const p = photo('inbox')
    fs.mkdirSync(M('origin', 'inbox'), { recursive: true })
    fs.renameSync(p.src, M('origin', 'inbox', `photo-${p.n}.jpg`))
    expect(await organizeAsset(p.id)).toBe('moved')
    expect(assetPath(p.id)).toBe(M('origin', 'inbox', `photo-${p.n}.jpg`))
  })

  it('leaves photos without any variant and studio files alone', async () => {
    const src = M('inbox', 'plain.jpg')
    fs.writeFileSync(src, 'plain')
    const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, bytes, status, subject) VALUES ('plain.jpg', ?, 'image', 1, 'inbox', 'scene')`).run(src).lastInsertRowid)
    fs.writeFileSync(M('generated', 'studio-1.png'), 'studio')
    expect(await organizeAsset(id)).toBe('nothing')
    expect(fs.existsSync(src)).toBe(true)
    expect(fs.existsSync(M('generated', 'studio-1.png'))).toBe(true)
  })
})
