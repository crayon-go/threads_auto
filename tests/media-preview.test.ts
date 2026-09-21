import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'
import { postMediaViews } from '../src/lib/media/post-preview'

const previewUrl = vi.hoisted(() => vi.fn((path: string, width?: number, hash?: string) =>
  `mock:${path}?width=${width ?? ''}&hash=${hash ?? ''}`))

vi.mock('@/lib/clients/media-host', () => ({ mediaPreviewUrl: previewUrl }))
vi.mock('@/lib/services/media-screener', () => ({
  screenFlagLabels: (flags: string | null) => flags ? JSON.parse(flags) : [],
}))

const source = '/synthetic/media/inbox/photo.png'
const generated = '/synthetic/media/generated/variant.png'
const sourceHash = 'a'.repeat(64)
const mediaHash = 'b'.repeat(64)

beforeEach(() => {
  db.prepare("INSERT INTO posts (id,type,status) VALUES (1,'post','approved'),(2,'post','published')").run()
  db.prepare(`INSERT INTO media_assets (id,filename,path,kind,status,screen_state,source_sha256)
    VALUES (1,'photo.png',?,'image','reserved','passed',?)`).run(source, sourceHash)
  db.prepare(`INSERT INTO media_assets (id,filename,path,kind,status,screen_state,screen_reason,screen_flags)
    VALUES (2,'photo.png','/synthetic/media/other/photo.png','image','inbox','blocked','synthetic reason','["synthetic flag"]')`).run()
  db.prepare(`INSERT INTO media_variants (id,asset_id,source_sha256,sha256,path)
    VALUES (1,1,?,?,?)`).run(sourceHash, mediaHash, generated)
  db.prepare('UPDATE media_assets SET active_variant_id=1 WHERE id=1').run()
  db.prepare(`INSERT INTO post_media
    (id,post_id,kind,local_path,generated_path,asset_id,variant_id,source_sha256,media_sha256)
    VALUES (1,1,'image',?,?,1,1,?,?)`).run(source, generated, sourceHash, mediaHash)
})

describe('identity-aware media previews', () => {
  it('pins final and comparison URLs to their respective hashes', () => {
    expect(postMediaViews([1]).get(1)?.[0]).toMatchObject({
      filename: 'variant.png', isVariation: true, isVerifiedVariant: true, screen: 'passed',
      thumbUrl: `mock:${generated}?width=320&hash=${mediaHash}`,
      fullUrl: `mock:${generated}?width=1400&hash=${mediaHash}`,
      originalUrl: `mock:${source}?width=1400&hash=${sourceHash}`,
    })
    expect(previewUrl).toHaveBeenCalledTimes(3)
  })

  it('uses asset identity for screening even when the persisted path points elsewhere', () => {
    db.prepare("UPDATE post_media SET asset_id=2 WHERE id=1").run()
    expect(postMediaViews([1]).get(1)?.[0]).toMatchObject({
      screen: 'blocked', screenReason: 'synthetic reason', screenFlags: ['synthetic flag'],
      isVerifiedVariant: false,
    })
  })

  it('only falls back to exact paths for legacy records with null asset IDs', () => {
    db.prepare('UPDATE post_media SET asset_id=NULL WHERE id=1').run()
    expect(postMediaViews([1]).get(1)?.[0]).toMatchObject({ screen: 'passed', isVerifiedVariant: false })
    db.prepare("UPDATE post_media SET local_path='/synthetic/media/unknown/photo.png' WHERE id=1").run()
    expect(postMediaViews([1]).get(1)?.[0].screen).toBeNull()
    db.prepare('UPDATE post_media SET asset_id=1 WHERE id=1').run()
    expect(postMediaViews([1]).get(1)?.[0].screen).toBe('passed')
  })

  it.each([null, 2])('retains archived used metadata and a historic variant when active ID is %s', (activeId) => {
    db.prepare(`INSERT INTO media_variants (id,asset_id,source_sha256,sha256,path)
      VALUES (2,1,?,?,'/synthetic/media/generated/new.png')`).run(sourceHash, 'c'.repeat(64))
    db.prepare("UPDATE media_assets SET status='used',deleted_at='2026-01-15',active_variant_id=? WHERE id=1").run(activeId)
    db.prepare('UPDATE post_media SET post_id=2 WHERE id=1').run()
    expect(postMediaViews([2]).get(2)?.[0]).toMatchObject({
      screen: 'passed', isVerifiedVariant: true, fullUrl: `mock:${generated}?width=1400&hash=${mediaHash}`,
    })
  })

  it.each([
    'UPDATE post_media SET variant_id=NULL',
    'UPDATE post_media SET source_sha256=NULL',
    'UPDATE post_media SET media_sha256=NULL',
    "UPDATE post_media SET source_sha256='wrong'",
    "UPDATE post_media SET media_sha256='wrong'",
    "UPDATE post_media SET generated_path='/synthetic/media/generated/wrong.png'",
    "UPDATE post_media SET local_path='/synthetic/media/inbox/wrong.png'",
    'UPDATE media_variants SET asset_id=2',
    "UPDATE media_variants SET source_sha256='wrong'",
    "UPDATE media_variants SET sha256='wrong'",
    "UPDATE media_variants SET path='/synthetic/media/generated/wrong.png'",
    "UPDATE media_assets SET source_sha256='wrong' WHERE id=1",
  ])('never treats a generated path alone as verified: %s', (mutation) => {
    db.exec(mutation)
    expect(postMediaViews([1]).get(1)?.[0]).toMatchObject({ isVariation: true, isVerifiedVariant: false })
  })

  it('shows missing image variants as source references, not verified final media', () => {
    db.prepare('UPDATE post_media SET generated_path=NULL,variant_id=NULL,media_sha256=NULL').run()
    expect(postMediaViews([1]).get(1)?.[0]).toMatchObject({
      isVariation: false, isVerifiedVariant: false, originalUrl: null,
      fullUrl: `mock:${source}?width=1400&hash=${sourceHash}`,
    })
  })

  it('previews original video bytes without image resizing or variant readiness', () => {
    db.prepare("UPDATE post_media SET kind='video',generated_path=NULL,variant_id=NULL,media_sha256=?").run(sourceHash)
    expect(postMediaViews([1]).get(1)?.[0]).toMatchObject({
      kind: 'video', isVariation: false, isVerifiedVariant: false, originalUrl: null,
      thumbUrl: `mock:${source}?width=&hash=${sourceHash}`,
      fullUrl: `mock:${source}?width=&hash=${sourceHash}`,
    })
  })

  it('keeps attachment grouping and ordering and handles empty inputs', () => {
    db.prepare(`INSERT INTO post_media (id,post_id,kind,local_path,position)
      VALUES (2,1,'image',?,2),(3,1,'image',?,1),(4,2,'image',?,0)`).run(source, source, source)
    const views = postMediaViews([1, 2])
    expect(views.get(1)?.map((view) => view.id)).toEqual([1, 3, 2])
    expect(views.get(2)?.map((view) => view.id)).toEqual([4])
    expect(postMediaViews([]).size).toBe(0)
    expect(postMediaViews([999]).size).toBe(0)
  })
})
