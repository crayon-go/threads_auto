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
function photo(opts: { post?: 'published' | 'approved'; used?: boolean } = {}) {
  const n = ++seq
  const src = M('inbox', `photo-${n}.jpg`)
  const variant = M('generated', `asset-${n}-legacy.jpg`)
  fs.mkdirSync(path.dirname(src), { recursive: true })
  fs.mkdirSync(path.dirname(variant), { recursive: true })
  fs.writeFileSync(src, `source-${n}`)
  fs.writeFileSync(variant, `variant-${n}`)
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, bytes, status, subject, source_sha256)
    VALUES (?, ?, 'image', 1, ?, 'scene', ?)`).run(`photo-${n}.jpg`, src, opts.used ? 'used' : 'inbox', sha(`source-${n}`)).lastInsertRowid)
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

// 2026-12-14: 사진은 inbox 에 그대로 두고, Threads 에 올라간 사진만 media/uploaded 로. 게시용 사본은 media/.posting
describe('사진 폴더 정리', () => {
  it('moves a posted photo to uploaded/ and its old copy to .posting/, with every DB path', async () => {
    const p = photo({ post: 'published', used: true })
    expect(await organizeAsset(p.id)).toBe('moved')
    expect(assetPath(p.id)).toBe(M('uploaded', `photo-${p.n}.jpg`))
    expect(variantPath(p.vid)).toBe(M('.posting', `asset-${p.n}-legacy.jpg`))
    expect(fs.readFileSync(M('uploaded', `photo-${p.n}.jpg`), 'utf8')).toBe(`source-${p.n}`)
    expect(fs.existsSync(p.src)).toBe(false)
    expect(fs.existsSync(p.variant)).toBe(false)
    // 올라간 글의 첨부 기록도 새 경로로
    expect(db.prepare('SELECT local_path, generated_path FROM post_media WHERE post_id=?').get(p.postId))
      .toEqual({ local_path: assetPath(p.id), generated_path: variantPath(p.vid) })
    expect(await organizeAsset(p.id)).toBe('nothing')
  })

  it('keeps a photo that has not gone up in inbox — only its stray copy moves', async () => {
    const p = photo()
    expect(await organizeAsset(p.id)).toBe('moved')
    expect(assetPath(p.id)).toBe(p.src)
    expect(fs.existsSync(p.src)).toBe(true)
    expect(variantPath(p.vid)).toBe(M('.posting', `asset-${p.n}-legacy.jpg`))
    expect(await organizeAsset(p.id)).toBe('nothing')
  })

  it('does not move a photo attached to a post that has not gone up yet, or one being worked on', async () => {
    const open = photo({ post: 'approved', used: true })
    expect(await organizeAsset(open.id)).toBe('skipped')
    expect(assetPath(open.id)).toBe(open.src)
    expect(fs.existsSync(open.src)).toBe(true)
    // 글이 올라가면 다음 정리에서 옮긴다
    db.prepare("UPDATE posts SET status='published' WHERE id=?").run(open.postId)
    expect(await organizeAsset(open.id)).toBe('moved')
    expect(assetPath(open.id)).toBe(M('uploaded', `photo-${open.n}.jpg`))

    const busy = photo({ used: true })
    db.prepare("UPDATE media_assets SET variation_token='other', variation_started_at='2026-01-15T12:00:00Z' WHERE id=?").run(busy.id)
    expect(await organizeAsset(busy.id)).toBe('skipped')
    expect(fs.existsSync(busy.src)).toBe(true)
  })

  it('finds a file that was moved right before the server stopped and fixes only the DB', async () => {
    const p = photo({ used: true })
    fs.mkdirSync(M('uploaded'), { recursive: true })
    fs.renameSync(p.src, M('uploaded', `photo-${p.n}.jpg`))
    expect(await organizeAsset(p.id)).toBe('moved')
    expect(assetPath(p.id)).toBe(M('uploaded', `photo-${p.n}.jpg`))
  })

  it('sweeps every posted photo still outside uploaded/, and nothing once they are there', async () => {
    const a = photo({ used: true })
    const b = photo()
    db.prepare("UPDATE media_variants SET path=? WHERE id=?").run(M('.posting', `asset-${b.n}-legacy.jpg`), b.vid)
    expect((await organizeMediaFolders()).moved).toBeGreaterThanOrEqual(1)
    expect(assetPath(a.id)).toBe(M('uploaded', `photo-${a.n}.jpg`))
    expect(assetPath(b.id)).toBe(b.src)
    expect(await organizeMediaFolders()).toEqual({ moved: 0, skipped: 0 })
  })

  it('leaves inbox photos without any copy and studio files alone', async () => {
    const src = M('inbox', 'plain.jpg')
    fs.writeFileSync(src, 'plain')
    const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, bytes, status, subject) VALUES ('plain.jpg', ?, 'image', 1, 'inbox', 'scene')`).run(src).lastInsertRowid)
    fs.writeFileSync(M('generated', 'studio-1.png'), 'studio')
    expect(await organizeAsset(id)).toBe('nothing')
    expect(fs.existsSync(src)).toBe(true)
    expect(fs.existsSync(M('generated', 'studio-1.png'))).toBe(true)
  })
})

it('leaves coupang product and hook images in media/coupang even after they go up (2026-12-16)', async () => {
  const file = M('coupang', 'coupang-hook-1.jpg')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'hook')
  const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, bytes, status, category) VALUES ('coupang-hook-1.jpg', ?, 'image', 1, 'used', 'coupang')`).run(file).lastInsertRowid)
  db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path, created_at) VALUES (?, 'a', 'b', ?, '2026-01-01T00:00:00Z')`).run(id, file)
  expect(await organizeAsset(id)).toBe('nothing')
  expect(assetPath(id)).toBe(file)
  expect(fs.existsSync(file)).toBe(true)
})
