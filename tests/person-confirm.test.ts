import { expect, it, vi } from 'vitest'
import { personConfirmedSql } from '../src/lib/services/person-confirm'
import { createDraft } from '@/lib/services/composer'
import { db } from './setup'

// The production aliases are blocked by the shared setup; load only what the publish guard needs.
vi.mock('@/lib/media/categories', async () => import('../src/lib/media/categories'))
vi.mock('@/lib/media/screen-reason', () => import('../src/lib/media/screen-reason'))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: vi.fn() }))
const { blockedAttachmentReason } = await import('../src/lib/services/media-screener')

function asset(subject: 'person' | 'scene', kind: 'image' | 'video' = 'image') {
  const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, status, screen_state, subject, source_sha256)
    VALUES (?, ?, ?, 'inbox', 'passed', ?, 'src')`).run(`${subject}.jpg`, `/synthetic/${subject}-${Math.random()}.jpg`, kind, subject).lastInsertRowid)
  const variant = Number(db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path) VALUES (?, 'src', 'v', ?)`)
    .run(id, `/synthetic/generated-${id}-${Math.random()}.png`).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variant, id)
  return { id, variant }
}
const usable = () => (db.prepare(`SELECT id FROM media_assets WHERE ${personConfirmedSql()} ORDER BY id`).all() as { id: number }[]).map((r) => r.id)

it('uses person photos only after a person confirms the current variant; other photos need no confirmation', () => {
  const person = asset('person')
  const scene = asset('scene')
  const video = asset('person', 'video')
  expect(usable()).toEqual([scene.id, video.id])

  db.prepare('UPDATE media_assets SET confirmed_variant_id=active_variant_id WHERE id=?').run(person.id)
  expect(usable()).toEqual([person.id, scene.id, video.id])

  // Choosing a different variant withdraws the confirmation.
  const other = Number(db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path) VALUES (?, 'src', 'w', '/synthetic/other.png')`)
    .run(person.id).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(other, person.id)
  expect(usable()).toEqual([scene.id, video.id])
})

it('refuses to publish a post that already carries an unconfirmed person photo', () => {
  const person = asset('person')
  const post = createDraft({ text: 'Synthetic', media_type: 'IMAGE' }, { forceStatus: 'pending' })
  if (!post.ok) throw new Error(post.error)
  db.prepare(`INSERT INTO post_media (post_id, kind, local_path, position, asset_id) VALUES (?, 'image', '/synthetic/x.jpg', 0, ?)`).run(post.id, person.id)
  expect(blockedAttachmentReason(post.id)).toContain('확인하지 않은 인물 사진')
  db.prepare('UPDATE media_assets SET confirmed_variant_id=active_variant_id WHERE id=?').run(person.id)
  expect(blockedAttachmentReason(post.id)).toBeNull()
})
