import { beforeEach, expect, it, vi } from 'vitest'
import { db } from './setup'
import { confirmPeopleAction, confirmPersonAction } from '../src/app/media/actions'

const mock = vi.hoisted(() => ({ digest: vi.fn() }))
vi.mock('@/lib/services/media-manager', async () => import('../src/lib/services/media-manager'))
vi.mock('@/lib/services/media-variants', () => ({
  recoverStuckVariations: vi.fn(), variationPath: vi.fn(), ensureVariation: vi.fn(), MAX_VARIATION_ATTEMPTS: 2,
}))
vi.mock('@/lib/services/media-screener', () => ({ USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')" }))
vi.mock('@/lib/services/media-integrity', () => ({ captureAssetSnapshot: vi.fn() }))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: mock.digest }))
vi.mock('@/lib/media/spec', () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/paths', () => ({ INBOX_DIR: '/synthetic/inbox', INBOX_PERSON_DIR: '/synthetic/inbox_person', UPLOAD_DIR: '/synthetic/uploads',
  GENERATED_DIR: '/synthetic/generated', relativeToProject: (p: string) => p, isInsideMedia: () => true, ensureMediaDirs: vi.fn() }))
vi.mock('@/lib/media/image-prep', () => ({ readImageInfo: vi.fn() }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logError: vi.fn(), logWarn: vi.fn() }))

function asset(subject: 'person' | 'scene', sha = 'good') {
  const id = Number(db.prepare(`INSERT INTO media_assets (filename, path, kind, status, screen_state, subject, source_sha256)
    VALUES ('p.jpg', ?, 'image', 'inbox', 'passed', ?, 'src')`).run(`/synthetic/inbox/${Math.random()}.jpg`, subject).lastInsertRowid)
  const variant = Number(db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path) VALUES (?, 'src', ?, ?)`)
    .run(id, sha, `/synthetic/generated/${id}.png`).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variant, id)
  return id
}
const confirmed = (id: number) => (db.prepare('SELECT confirmed_variant_id AS c FROM media_assets WHERE id=?').get(id) as { c: number | null }).c

beforeEach(() => mock.digest.mockReset().mockResolvedValue('good'))

it('confirms the current variant of a person photo, and can withdraw it', async () => {
  const id = asset('person')
  expect(await confirmPersonAction(id, true)).toMatchObject({ ok: true })
  expect(confirmed(id)).not.toBeNull()
  expect(await confirmPersonAction(id, false)).toMatchObject({ ok: true })
  expect(confirmed(id)).toBeNull()
})

it('refuses photos without people and variants whose file changed', async () => {
  expect(await confirmPersonAction(asset('scene'), true)).toMatchObject({ ok: false })
  const changed = asset('person', 'expected-hash')
  expect(await confirmPersonAction(changed, true)).toMatchObject({ ok: false, message: expect.stringContaining('파일') })
  expect(confirmed(changed)).toBeNull()
})

it('confirms many at once and reports the ones that failed', async () => {
  const a = asset('person')
  const b = asset('person')
  const bad = asset('person', 'expected-hash')
  const r = await confirmPeopleAction([a, b, bad, a])
  expect(r).toMatchObject({ ok: true, failed: [bad], message: expect.stringContaining('2장 확인, 1장 실패') })
  expect([confirmed(a), confirmed(b), confirmed(bad)].map(Boolean)).toEqual([true, true, false])
  expect(await confirmPeopleAction([])).toMatchObject({ ok: false })
})
