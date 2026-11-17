import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaAssetRow } from '../src/lib/services/media-manager'
import { applyOriginalCopy, ensureVariation, MAX_VARIATION_ATTEMPTS, ORIGINAL_COPY_GUIDE, recoverStuckVariations, variationPath } from '../src/lib/services/media-variants'

const state = vi.hoisted(() => ({
  db: undefined as unknown as Database.Database,
  files: new Map<string, Buffer>(), dirs: new Set<string>(), realpaths: new Map<string, string>(), sequence: 0,
  digest: vi.fn(), edit: vi.fn(), blocked: vi.fn(), configured: vi.fn(), settings: vi.fn(),
  prepare: vi.fn(), prepareEdit: vi.fn(), info: vi.fn(),
  mkdir: vi.fn(), mkdtemp: vi.fn(), copyFile: vi.fn(), rename: vi.fn(), unlink: vi.fn(), rm: vi.fn(),
  realpath: vi.fn(), stat: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ getDb: () => state.db }))
vi.mock('@/lib/clients/azure-image', () => ({
  editImage: state.edit, isAzureImageConfigured: state.configured,
  isAbortError: (error: unknown) => error instanceof Error && error.name === 'AbortError',
  ContentFilterError: class ContentFilterError extends Error {},
}))
vi.mock('@/lib/services/media-bindings', () => ({ assetMutationBlocked: state.blocked }))
vi.mock('@/lib/settings', () => ({ getSettings: state.settings }))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: state.digest }))
vi.mock('@/lib/media/paths', () => ({
  GENERATED_DIR: '/synthetic/generated',
  GENERATED_DIRS: ['/synthetic/generated', '/synthetic/generated/inbox', '/synthetic/generated/inbox_person'],
  generatedDir: (folder: string) => `/synthetic/generated/${folder}`,
  mediaFolderOf: (asset: { path: string }) => asset.path.includes('/inbox_person/') ? 'inbox_person' : 'inbox',
  isInsideMedia: (file: string) => {
    const resolved = path.resolve(file)
    return resolved.startsWith('/synthetic/')
  },
}))
vi.mock('@/lib/media/spec', () => ({ IMAGE_MAX_WIDTH: 1440, IMAGE_MAX_BYTES: 8 * 1024 * 1024 }))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/persona-face', () => ({ TONE_ONLY_CATEGORIES: new Set(['crew_cabin']), PERSONA_FACE_REFS: ['/synthetic/studio/persona/face-a.png'], personaFacePrompt: (c: string | null) => `PERSONA FACE ${c}` }))
vi.mock('@/lib/media/image-prep', () => ({
  prepareImage: state.prepare, prepareForImageEdit: state.prepareEdit, readImageInfoWithDigest: state.info,
  checkImage: (info: { width: number }) => info.width < 320 ? '이미지 폭이 너무 작습니다.' : null,
}))
vi.mock('node:fs/promises', () => ({ default: {
  mkdir: state.mkdir, mkdtemp: state.mkdtemp, copyFile: state.copyFile,
  rename: state.rename, unlink: state.unlink, rm: state.rm,
  realpath: state.realpath, stat: state.stat,
} }))

const source = '/synthetic/inbox/same.jpg'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const getAsset = (id = 1) => state.db.prepare('SELECT * FROM media_assets WHERE id=?').get(id) as MediaAssetRow
const variants = () => state.db.prepare('SELECT * FROM media_variants').all()
const change = (sql: string) => state.db.exec(`UPDATE media_assets SET ${sql} WHERE id=1`)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const DEADLINE_MS = 30 * 60_000

beforeEach(() => {
  state.db = new Database(':memory:')
  // Explicit Stage 5 contract, independent of migrations and the operating database.
  state.db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE media_assets (id INTEGER PRIMARY KEY, filename TEXT, path TEXT UNIQUE, kind TEXT,
      bytes INTEGER, status TEXT, note TEXT, used_by_post_id INTEGER, variation_attempts INTEGER DEFAULT 0,
      screen_state TEXT DEFAULT 'passed', screen_reason TEXT, screen_flags TEXT, screened_at TEXT,
      subject TEXT, category TEXT, created_at TEXT, used_at TEXT, source_sha256 TEXT,
      active_variant_id INTEGER REFERENCES media_variants(id), variation_token TEXT, variation_started_at TEXT, deleted_at TEXT,
      persona_remake INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE media_variants (id INTEGER PRIMARY KEY, asset_id INTEGER REFERENCES media_assets(id),
      source_sha256 TEXT NOT NULL, sha256 TEXT NOT NULL, path TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL,
      parent_variant_id INTEGER REFERENCES media_variants(id), guide TEXT);
    INSERT INTO media_assets (id, filename, path, kind, status) VALUES (1, 'same.jpg', '${source}', 'image', 'inbox');`)
  state.files.clear()
  state.dirs.clear()
  state.realpaths.clear()
  state.sequence = 0
  state.files.set(source, Buffer.from('jpeg:source'))
  state.realpath.mockReset().mockImplementation(async (file: string) => {
    if (!state.files.has(file)) throw new Error('Missing synthetic file')
    return state.realpaths.get(file) ?? file
  })
  state.stat.mockReset().mockImplementation(async (file: string) => ({
    isFile: () => state.files.has(file), size: state.files.get(file)?.length,
  }))
  state.digest.mockReset().mockImplementation(async (file: string) => {
    const bytes = state.files.get(file)
    if (!bytes) throw new Error(`Missing synthetic file ${file}`)
    return digest(bytes)
  })
  state.settings.mockReset().mockReturnValue({ image_variation_enabled: true, image_variation_prompt: 'Synthetic prompt' })
  state.configured.mockReset().mockReturnValue(true)
  state.blocked.mockReset().mockReturnValue(null)
  state.mkdir.mockReset().mockResolvedValue(undefined)
  state.mkdtemp.mockReset().mockImplementation(async (prefix: string) => {
    const dir = `${prefix}${++state.sequence}`
    state.dirs.add(dir)
    return dir
  })
  state.copyFile.mockReset().mockImplementation(async (from: string, to: string) => {
    if (!state.files.has(from)) throw new Error('Missing synthetic source')
    state.files.set(to, Buffer.from(state.files.get(from)!))
  })
  state.rename.mockReset().mockImplementation(async (from: string, to: string) => {
    expect(state.files.has(to)).toBe(false)
    if (!state.files.has(from)) throw new Error('Missing synthetic output')
    state.files.set(to, state.files.get(from)!)
    state.files.delete(from)
  })
  state.unlink.mockReset().mockImplementation(async (file: string) => { state.files.delete(file) })
  state.rm.mockReset().mockImplementation(async (dir: string) => {
    for (const file of state.files.keys()) if (file.startsWith(`${dir}/`)) state.files.delete(file)
    state.dirs.delete(dir)
  })
  state.info.mockReset().mockImplementation(async (file: string) => {
    const bytes = state.files.get(file)
    if (!bytes || !/^(jpeg|png):/.test(bytes.toString())) throw new Error('Synthetic decode failure')
    return { info: { width: 640, height: 480, format: bytes.toString().split(':')[0], bytes: bytes.length },
      sha256: digest(bytes) }
  })
  state.prepare.mockReset().mockImplementation(async (file: string) => ({ path: file, created: false }))
  state.prepareEdit.mockReset().mockImplementation(async (file: string) => ({ path: file, created: false }))
  state.edit.mockReset().mockImplementation(async (opts: { outDir: string; imagePath: string; outBasename: string }) => {
    expect(opts.outDir).toMatch(/^\/synthetic\/generated\/\.variant-\d+-/)
    expect(path.dirname(opts.imagePath)).toBe(opts.outDir)
    const file = path.join(opts.outDir, `${opts.outBasename}-gen.png`)
    state.files.set(file, Buffer.from('png:result'))
    return { path: file, paths: [file] }
  })
})

afterEach(() => { state.db.close() })

async function create() {
  const result = await ensureVariation(getAsset())
  expect(result.status).toBe('created')
  if (result.status !== 'created') throw new Error(JSON.stringify(result))
  return result.path
}

describe('registered immutable media variants', () => {
  it('claims synchronously, stages privately, registers only after rename, and caches verified bytes', async () => {
    const operation = ensureVariation(getAsset())
    expect(getAsset().variation_token).toBeTruthy()
    expect(variants()).toEqual([])
    const result = await operation
    expect(result.status).toBe('created')
    const asset = getAsset()
    const registered = variants()[0] as { id: number; path: string; sha256: string; source_sha256: string }
    expect(asset.active_variant_id).toBe(registered.id)
    expect(asset.source_sha256).toBe(digest(state.files.get(source)!))
    expect(registered.path).toMatch(new RegExp(`/asset-1-${asset.source_sha256}-${registered.sha256}-[a-f0-9-]+\\.png$`))
    expect(state.files.get(registered.path)).toEqual(Buffer.from('png:result'))
    expect(state.dirs.size).toBe(0)
    expect(asset.variation_token).toBeNull()
    expect(await variationPath(source)).toBe(registered.path)
    expect(await ensureVariation(getAsset())).toEqual({ status: 'cached', path: registered.path })
    expect(state.edit).toHaveBeenCalledTimes(1)
  })

  it('sends person photos with the persona reference faces and the face prompt, scene photos without (2026-11-17)', async () => {
    state.files.set('/synthetic/studio/persona/face-a.png', Buffer.from('png:face'))
    change("subject='person', category='crew_cabin'")
    expect((await ensureVariation(getAsset())).status).toBe('created')
    const personCall = state.edit.mock.calls[0][0] as { prompt: string; referencePaths?: string[] }
    expect(personCall.prompt).toContain('PERSONA FACE crew_cabin')
    expect(personCall.prompt).not.toContain('Synthetic prompt')
    expect(personCall.referencePaths).toHaveLength(1)
    expect(personCall.referencePaths![0]).toMatch(/face-0\.png$/)

    change("subject='scene', category=NULL")
    expect((await ensureVariation(getAsset(), { force: true })).status).toBe('created')
    const sceneCall = state.edit.mock.calls[1][0] as { prompt: string; referencePaths?: string[] }
    expect(sceneCall.prompt).toContain('Synthetic prompt')
    expect(sceneCall.referencePaths).toBeUndefined()
  })

  it('never falls back to a basename, even with a legacy file or another same-named asset', async () => {
    state.files.set('/synthetic/generated/same-gen.png', Buffer.from('png:legacy'))
    expect(await variationPath(source)).toBeNull()
    await create()
    expect(await variationPath('/synthetic/elsewhere/same.jpg')).toBeNull()
    state.db.prepare(`INSERT INTO media_assets (id, filename, path, kind, status, active_variant_id, source_sha256)
      VALUES (2, 'same.jpg', ?, 'image', 'inbox', ?, ?)`).run('/synthetic/other/same.jpg', getAsset().active_variant_id, getAsset().source_sha256)
    state.files.set('/synthetic/other/same.jpg', Buffer.from('jpeg:source'))
    expect(await variationPath('/synthetic/other/same.jpg')).toBeNull()
    const result = await ensureVariation(getAsset(2))
    expect(result.status).toBe('created')
    expect(variants()).toHaveLength(2)
  })

  it('forces a fresh unique variant while preserving old immutable files and rows', async () => {
    const first = await create()
    const result = await ensureVariation(getAsset(), { force: true })
    expect(result.status).toBe('created')
    if (result.status === 'created') expect(result.path).not.toBe(first)
    expect(state.files.has(first)).toBe(true)
    expect(variants()).toHaveLength(2)
  })

  it('uses the actual JPEG extension even when Azure names its response PNG', async () => {
    state.edit.mockImplementationOnce(async ({ outDir }: { outDir: string }) => {
      const file = `${outDir}/result-gen.png`
      state.files.set(file, Buffer.from('jpeg:result'))
      return { path: file }
    })
    expect(await create()).toMatch(/\.jpg$/)
  })

  it.each(['source', 'variant', 'missing', 'decode'] as const)('rejects a %s-invalid cache', async (kind) => {
    const file = await create()
    if (kind === 'source') state.files.set(source, Buffer.from('jpeg:replacement'))
    if (kind === 'variant') state.files.set(file, Buffer.from('png:tampered'))
    if (kind === 'missing') state.files.delete(file)
    if (kind === 'decode') state.info.mockRejectedValueOnce(new Error('Decode failed'))
    expect(await variationPath(source)).toBeNull()
    expect(state.files.has(source)).toBe(true)
  })

  it.each([false, true])('requires source recheck instead of paying for changed source bytes (force=%s)', async (force) => {
    const old = await create()
    const before = getAsset()
    state.files.set(source, Buffer.from('jpeg:new-source'))
    expect(await ensureVariation(getAsset(), { force })).toEqual({
      status: 'skipped', reason: '원본 파일이 변경됐습니다. 사진을 다시 검사한 뒤 변형해 주세요.',
    })
    expect(state.edit).toHaveBeenCalledTimes(1)
    expect(getAsset()).toEqual(before)
    expect(variants()).toHaveLength(1)
    expect(state.files.has(old)).toBe(true)
  })

  it('rejects a cache when matching pre/post hashes surround decoding different bytes', async () => {
    const file = await create()
    const valid = state.files.get(file)!
    const corrupt = Buffer.from('corrupt cached bytes')
    state.files.set(file, corrupt)
    state.db.prepare('UPDATE media_variants SET sha256=?').run(digest(corrupt))
    const before = getAsset()
    const history = variants()
    const decode = state.info.getMockImplementation()!
    state.info.mockImplementationOnce(async (p: string) => {
      state.files.set(p, valid)
      const info = await decode(p)
      state.files.set(p, corrupt)
      return info
    })
    expect(await state.digest(file)).toBe(digest(corrupt))
    const cached = await variationPath(source)
    expect(state.info).toHaveBeenLastCalledWith(file)
    expect(await state.digest(file)).toBe(digest(corrupt))
    expect(getAsset()).toEqual(before)
    expect(variants()).toEqual(history)
    expect(state.files.get(file)).toEqual(corrupt)
    expect(cached).toBeNull()
  })

  it('rechecks the active pointer after asynchronous cache verification', async () => {
    await create()
    const originalDigest = state.digest.getMockImplementation()!
    state.digest.mockImplementationOnce(async (file) => {
      const hash = await originalDigest(file)
      change('active_variant_id=NULL')
      return hash
    })
    expect(await variationPath(source)).toBeNull()
  })

  it('does not expose partially written staging output as a cache', async () => {
    state.edit.mockImplementationOnce(async ({ outDir }: { outDir: string }) => {
      const file = `${outDir}/result.png`
      state.files.set(file, Buffer.from('png:partial'))
      expect(await variationPath(source)).toBeNull()
      expect(variants()).toEqual([])
      state.files.set(file, Buffer.from('png:complete'))
      return { path: file }
    })
    const file = await create()
    expect(state.files.get(file)).toEqual(Buffer.from('png:complete'))
  })

  it('blocks concurrent operations, including force, before a second filesystem or AI operation', async () => {
    const firstHash = deferred<string>()
    state.digest.mockImplementationOnce(() => firstHash.promise)
    const first = ensureVariation(getAsset())
    const token = getAsset().variation_token
    expect((await ensureVariation(getAsset(), { force: true })).status).toBe('skipped')
    expect(getAsset().variation_token).toBe(token)
    expect(state.edit).not.toHaveBeenCalled()
    firstHash.resolve(digest(state.files.get(source)!))
    expect((await first).status).toBe('created')
  })

  it.each([null, 'not-a-date', '2026-01-15T11:31:00Z'])('fails closed for a live or invalid lease %s', async (started) => {
    state.db.prepare('UPDATE media_assets SET variation_token=?, variation_started_at=?').run('other', started)
    expect((await ensureVariation(getAsset())).status).toBe('skipped')
    expect(state.digest).not.toHaveBeenCalled()
    expect(getAsset().variation_token).toBe('other')
  })

  it('reclaims a lease after 30 minutes', async () => {
    change("variation_token='expired', variation_started_at='2026-01-15T11:30:00Z'")
    await create()
  })

  it.each([
    ['disabled', '설정에서 사진 변형이 꺼져 있습니다.'],
    ['unconfigured', '이미지 API 설정을 확인해 주세요.'],
    ['video', '비디오는 변형하지 않습니다.'],
    ['cancelled', null],
  ])('skips %s requests without filesystem work or a lingering lease', async (reason, message) => {
    const controller = new AbortController()
    if (reason === 'disabled') state.settings.mockReturnValue({ image_variation_enabled: false })
    if (reason === 'unconfigured') state.configured.mockReturnValue(false)
    if (reason === 'video') change("kind='video'")
    if (reason === 'cancelled') controller.abort()
    expect(await ensureVariation(getAsset(), { signal: controller.signal }))
      .toEqual(reason === 'cancelled' ? { status: 'cancelled' } : { status: 'skipped', reason: message })
    expect(state.digest).not.toHaveBeenCalled()
    expect(getAsset().variation_token).toBeNull()
  })

  it.each(['used', 'missing', 'rejected'])('does not vary a %s asset', async (status) => {
    change(`status='${status}'`)
    expect((await ensureVariation(getAsset())).status).toBe('skipped')
    expect(state.digest).not.toHaveBeenCalled()
  })

  it('respects deletion and protected posts before doing IO', async () => {
    state.blocked.mockReturnValue('이 사진을 사용하는 글이 처리 중입니다.')
    expect(await ensureVariation(getAsset())).toEqual({ status: 'skipped', reason: '이 사진을 사용하는 글이 처리 중입니다.' })
    state.blocked.mockReturnValue(null)
    change("deleted_at='deleted'")
    expect(await ensureVariation(getAsset())).toEqual({ status: 'cancelled' })
    expect(state.digest).not.toHaveBeenCalled()
  })

  it.each([
    "path='/synthetic/moved.jpg'", "status='used'", "deleted_at='deleted'",
    "source_sha256='changed'", "subject='person'", "used_by_post_id=42", "screen_state='blocked'",
    "variation_token='new-owner'", "active_variant_id=NULL",
  ])('cannot activate after asset mutation: %s', async (mutation) => {
    const old = await create()
    const originalEdit = state.edit.getMockImplementation()!
    state.edit.mockImplementationOnce(async (opts) => {
      const result = await originalEdit(opts)
      change(mutation)
      return result
    })
    expect(await ensureVariation(getAsset(), { force: true })).toEqual({ status: 'cancelled' })
    expect(variants()).toHaveLength(1)
    expect(state.files.has(old)).toBe(true)
    expect(state.files.has(source)).toBe(true)
    expect(state.dirs.size).toBe(0)
    expect(getAsset().variation_attempts).toBe(0)
    if (mutation.includes('new-owner')) expect(getAsset().variation_token).toBe('new-owner')
  })

  it.each(['abort', 'source', 'protected', 'hard-delete', 'lease-expired'])('discards a completed AI result after %s', async (mutation) => {
    const controller = new AbortController()
    const originalEdit = state.edit.getMockImplementation()!
    state.edit.mockImplementationOnce(async (opts) => {
      const result = await originalEdit(opts)
      if (mutation === 'abort') controller.abort()
      if (mutation === 'source') state.files.set(source, Buffer.from('jpeg:changed-during-generation'))
      if (mutation === 'protected') state.blocked.mockReturnValue('Post now publishing')
      if (mutation === 'hard-delete') state.db.exec('DELETE FROM media_assets')
      if (mutation === 'lease-expired') vi.setSystemTime(new Date('2026-01-15T12:30:00Z'))
      return result
    })
    expect(await ensureVariation(getAsset(), { signal: controller.signal })).toEqual({ status: 'cancelled' })
    await flush()
    expect(variants()).toEqual([])
    expect([...state.files.keys()]).toEqual([source])
    expect(state.dirs.size).toBe(0)
  })

  it('rechecks CAS after rename and deletes only the uncommitted unique output', async () => {
    const old = await create()
    const originalRename = state.rename.getMockImplementation()!
    state.rename.mockImplementationOnce(async (from, to) => {
      await originalRename(from, to)
      change('active_variant_id=NULL')
    })
    expect(await ensureVariation(getAsset(), { force: true })).toEqual({ status: 'cancelled' })
    expect(variants()).toHaveLength(1)
    expect([...state.files.keys()].sort()).toEqual([source, old].sort())
  })

  it('rejects a source that changed while copying the private input, before calling Azure', async () => {
    const originalCopy = state.copyFile.getMockImplementation()!
    state.copyFile.mockImplementationOnce(async (from, to) => {
      state.files.set(from, Buffer.from('jpeg:changed-before-copy'))
      await originalCopy(from, to)
    })
    expect(await ensureVariation(getAsset())).toEqual({ status: 'cancelled' })
    expect(state.edit).not.toHaveBeenCalled()
    expect(variants()).toEqual([])
    expect([...state.files.keys()]).toEqual([source])
  })

  it('cleans its newly created directory when cancellation arrives during mkdtemp', async () => {
    const controller = new AbortController()
    const originalMkdtemp = state.mkdtemp.getMockImplementation()!
    state.mkdtemp.mockImplementationOnce(async (prefix) => {
      const dir = await originalMkdtemp(prefix)
      controller.abort()
      return dir
    })
    expect(await ensureVariation(getAsset(), { signal: controller.signal })).toEqual({ status: 'cancelled' })
    await flush()
    expect(state.dirs.size).toBe(0)
    expect([...state.files.keys()]).toEqual([source])
    expect(getAsset().variation_attempts).toBe(0)
  })

  it('checks final output bytes after the atomic rename before registration', async () => {
    const originalRename = state.rename.getMockImplementation()!
    state.rename.mockImplementationOnce(async (from, to) => {
      await originalRename(from, to)
      state.files.set(to, Buffer.from('png:tampered-after-rename'))
    })
    expect((await ensureVariation(getAsset())).status).toBe('failed')
    expect(variants()).toEqual([])
    expect([...state.files.keys()]).toEqual([source])
  })

  it.each(['corrupt', 'jpeg:replacement'])('rejects decoded PNG swapped to %s before the registration digest', async (replacement) => {
    const decode = state.info.getMockImplementation()!
    state.info.mockImplementationOnce(async (file: string) => {
      const info = await decode(file)
      expect(info.info.format).toBe('png')
      state.files.set(file, Buffer.from(replacement))
      return info
    })
    const result = await ensureVariation(getAsset())
    expect({ status: result.status, rows: variants(), active: getAsset().active_variant_id,
      files: [...state.files.keys()], dirs: [...state.dirs] }).toEqual({
      status: 'failed', rows: [], active: null, files: [source], dirs: [],
    })
    expect(getAsset().variation_token).toBeNull()
  })

  it('rolls back the registry and cleans the new output if activation fails', async () => {
    const old = await create()
    state.db.exec(`CREATE TRIGGER reject_activation BEFORE UPDATE OF active_variant_id ON media_assets
      BEGIN SELECT RAISE(ABORT, 'Synthetic CAS failure'); END`)
    expect((await ensureVariation(getAsset(), { force: true })).status).toBe('failed')
    expect(variants()).toHaveLength(1)
    expect([...state.files.keys()].sort()).toEqual([source, old].sort())
    expect(getAsset().variation_attempts).toBe(1)
  })

  it.each(['corrupt', 'oversized', 'too-wide', 'too-narrow', 'escape', 'fit-failed'])('never registers %s output', async (failure) => {
    const sha256 = digest(Buffer.from('png:result'))
    if (failure === 'corrupt') state.info.mockRejectedValueOnce(new Error('Corrupt output'))
    if (failure === 'oversized') state.info.mockResolvedValueOnce({ info: { width: 640, height: 480, format: 'png', bytes: 9 * 1024 * 1024 }, sha256 })
    if (failure === 'too-wide') state.info.mockResolvedValueOnce({ info: { width: 1500, height: 480, format: 'png', bytes: 100 }, sha256 })
    if (failure === 'too-narrow') state.info.mockResolvedValueOnce({ info: { width: 200, height: 480, format: 'png', bytes: 100 }, sha256 })
    if (failure === 'escape') state.edit.mockResolvedValueOnce({ path: source })
    if (failure === 'fit-failed') state.prepare.mockRejectedValueOnce(new Error('Cannot fit'))
    expect((await ensureVariation(getAsset())).status).toBe('failed')
    expect(variants()).toEqual([])
    expect(getAsset().active_variant_id).toBeNull()
    expect([...state.files.keys()]).toEqual([source])
  })

  it('counts failures, stops at two, avoids original-fallback messaging, and resets only on success', async () => {
    state.edit.mockRejectedValue(new Error('Synthetic API failure'))
    expect((await ensureVariation(getAsset())).status).toBe('failed')
    expect(getAsset().variation_attempts).toBe(1)
    expect((await ensureVariation(getAsset())).status).toBe('failed')
    expect(getAsset().variation_attempts).toBe(MAX_VARIATION_ATTEMPTS)
    const stopped = await ensureVariation(getAsset())
    expect(stopped).toEqual({ status: 'skipped', reason: '변형이 2회 실패했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.' })
    expect(JSON.stringify(stopped)).not.toMatch(/use.*original|원본/)
    expect(getAsset().note).not.toMatch(/use.*original|원본/)
    expect((await ensureVariation(getAsset(), { force: true })).status).toBe('failed')
    expect(getAsset().variation_attempts).toBe(2)
    state.edit.mockImplementationOnce(async ({ outDir }: { outDir: string }) => {
      const file = `${outDir}/result.png`
      state.files.set(file, Buffer.from('png:success'))
      return { path: file }
    })
    expect((await ensureVariation(getAsset(), { force: true })).status).toBe('created')
    expect(getAsset().variation_attempts).toBe(0)
    expect(getAsset().note).toBeNull()
  })

  it('caps filtered attempts, but cancellation never increments attempts or deletes a prior variant', async () => {
    const old = await create()
    const { ContentFilterError } = await import('@/lib/clients/azure-image')
    state.edit.mockRejectedValueOnce(new ContentFilterError('Synthetic filter'))
    expect(await ensureVariation(getAsset(), { force: true })).toEqual({
      status: 'filtered', reason: 'Azure 안전 필터에 막혔습니다. 다른 사진을 선택해 주세요.',
    })
    expect(getAsset().variation_attempts).toBe(2)
    state.edit.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
    expect((await ensureVariation(getAsset(), { force: true })).status).toBe('cancelled')
    expect(getAsset().variation_attempts).toBe(2)
    expect(state.files.has(old)).toBe(true)
    expect(variants()).toHaveLength(1)
  })
})

describe('guided refinement of the registered variant', () => {
  type Row = { id: number; path: string; sha256: string; parent_variant_id: number | null; guide: string | null }
  const refineEdit = (bytes: string) => state.edit.mockImplementationOnce(async (opts: { outDir: string; imagePath: string }) => {
    expect(state.files.get(opts.imagePath)).toEqual(Buffer.from('png:result'))
    const file = `${opts.outDir}/result-gen.png`
    state.files.set(file, Buffer.from(bytes))
    return { path: file }
  })

  it('edits the registered variant, not the original, records lineage and activates the result', async () => {
    const basePath = await create()
    const base = variants()[0] as Row
    refineEdit('png:refined')
    const result = await ensureVariation(getAsset(), { force: true, refine: { baseVariantId: base.id, guide: '액자를 풍경화로' } })
    expect(result.status).toBe('created')
    const prompt = state.edit.mock.calls.at(-1)![0].prompt as string
    expect(prompt).toContain('수정 요청:\n액자를 풍경화로')
    expect(prompt).not.toContain('Synthetic prompt')
    const rows = variants() as Row[]
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ parent_variant_id: base.id, guide: '액자를 풍경화로', sha256: digest(Buffer.from('png:refined')) })
    expect(rows[0]).toMatchObject({ parent_variant_id: null, guide: null })
    expect(getAsset().active_variant_id).toBe(rows[1].id)
    expect(state.files.has(basePath)).toBe(true)
  })

  it('skips without paying when the registered variant changed while queued', async () => {
    await create()
    const base = variants()[0] as Row
    await ensureVariation(getAsset(), { force: true })
    const calls = state.edit.mock.calls.length
    expect(await ensureVariation(getAsset(), { refine: { baseVariantId: base.id, guide: 'x' } })).toEqual({
      status: 'skipped', reason: '기다리는 동안 선택된 변형본이 바뀌어 추가 변형을 건너뛰었습니다.',
    })
    expect(state.edit).toHaveBeenCalledTimes(calls)
    expect(variants()).toHaveLength(2)
  })

  it('refuses a tampered base variant file before calling Azure', async () => {
    const basePath = await create()
    const base = variants()[0] as Row
    state.files.set(basePath, Buffer.from('png:tampered'))
    expect((await ensureVariation(getAsset(), { refine: { baseVariantId: base.id, guide: 'x' } })).status).toBe('skipped')
    expect(state.edit).toHaveBeenCalledOnce()
    expect(getAsset().active_variant_id).toBe(base.id)
  })

  it('keeps the registered variant and the retry budget when refinement fails or is filtered', async () => {
    await create()
    const base = variants()[0] as Row
    const { ContentFilterError } = await import('@/lib/clients/azure-image')
    state.edit.mockRejectedValueOnce(new ContentFilterError('Synthetic filter'))
    expect(await ensureVariation(getAsset(), { refine: { baseVariantId: base.id, guide: 'x' } })).toEqual({
      status: 'filtered', reason: 'Azure 안전 필터에 막혔습니다. 수정 요청을 바꿔 다시 시도해 주세요.',
    })
    state.edit.mockRejectedValueOnce(new Error('Synthetic API failure'))
    expect((await ensureVariation(getAsset(), { refine: { baseVariantId: base.id, guide: 'x' } })).status).toBe('failed')
    expect(getAsset()).toMatchObject({ active_variant_id: base.id, variation_attempts: 0, note: null, variation_token: null })
    expect(variants()).toHaveLength(1)
    expect(state.dirs.size).toBe(0)
  })
})

describe('whole-operation deadline and late IO fencing', () => {
  it.each([
    ['mkdir', 'cancel'], ['write', 'cancel'], ['mkdir', 'deadline'], ['write', 'deadline'],
  ])('waits for underlying Azure %s after its public promise rejects on %s', async (phase, stop) => {
    const previous = await create()
    const pending = deferred<void>()
    let underlying!: Promise<unknown>
    state.edit.mockImplementationOnce((opts) => {
      // Model the real client's two lifetimes: public rejection precedes filesystem settlement.
      underlying = (async () => {
        await pending.promise
        state.dirs.add(opts.outDir)
        if (phase === 'write') state.files.set(`${opts.outDir}/late-result.png`, Buffer.from('png:late-output'))
        throw new DOMException('Synthetic late Azure cancellation', 'AbortError')
      })()
      opts.onWorkSettled(underlying.then(() => undefined, () => undefined))
      return Promise.reject(new DOMException('Synthetic early Azure cancellation', 'AbortError'))
    })
    const controller = new AbortController()
    const operation = ensureVariation(getAsset(), { force: true, signal: controller.signal })
    await flush()
    const oldDir = [...state.dirs][0]
    expect(oldDir).toBeTruthy()
    expect(state.rm).not.toHaveBeenCalledWith(oldDir, expect.anything())
    if (stop === 'cancel') controller.abort()
    else await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    expect(await operation).toEqual({ status: 'cancelled' })
    expect(getAsset().variation_token).toBeNull()
    expect(state.rm).not.toHaveBeenCalledWith(oldDir, expect.anything())
    expect(state.dirs.has(oldDir)).toBe(true)

    const successor = await ensureVariation(getAsset(), { force: true })
    if (successor.status !== 'created') throw new Error('Expected successor variant')
    const current = getAsset()
    const history = variants()
    pending.resolve()
    await underlying.catch(() => {})
    await flush()
    expect(state.rm).toHaveBeenCalledWith(oldDir, { recursive: true, force: true })
    expect(state.dirs.size).toBe(0)
    expect(getAsset()).toEqual(current)
    expect(variants()).toEqual(history)
    expect([...state.files.keys()].sort()).toEqual([source, previous, successor.path].sort())
    expect(state.unlink).not.toHaveBeenCalledWith(previous)
    expect(state.unlink).not.toHaveBeenCalledWith(successor.path)
  })

  it('releases all five queue callers when their file operations never settle before the deadline', async () => {
    const gate = deferred<void>()
    const originalDigest = state.digest.getMockImplementation()!
    state.digest.mockImplementation(async (file) => { await gate.promise; return originalDigest(file) })
    for (let id = 2; id <= 5; id++) {
      const file = `/synthetic/inbox/${id}.jpg`
      state.files.set(file, Buffer.from(`jpeg:source-${id}`))
      state.db.prepare(`INSERT INTO media_assets (id, filename, path, kind, status)
        VALUES (?, ?, ?, 'image', 'inbox')`).run(id, `${id}.jpg`, file)
    }
    const operations = [1, 2, 3, 4, 5].map((id) => ensureVariation(getAsset(id)))
    await flush()
    expect(state.digest).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    expect(await Promise.all(operations)).toEqual(Array.from({ length: 5 }, () => ({ status: 'cancelled' })))
    expect(state.db.prepare('SELECT id FROM media_assets WHERE variation_token IS NOT NULL').all()).toEqual([])
    expect(state.edit).not.toHaveBeenCalled()
    state.digest.mockImplementation(originalDigest)
    await create()
    gate.resolve()
    await flush()
    expect(variants()).toHaveLength(1)
    expect(state.edit).toHaveBeenCalledOnce()
  })

  it('settles at 30 minutes with a hung source digest, then permits a new claim', async () => {
    const hash = deferred<string>()
    state.digest.mockImplementationOnce(() => hash.promise)
    let settled = false
    const operation = ensureVariation(getAsset()).then((result) => { settled = true; return result })
    await flush()
    expect(state.digest).toHaveBeenCalledOnce()
    const oldToken = getAsset().variation_token
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1)
    expect(settled).toBe(false)
    expect(getAsset().variation_token).toBe(oldToken)
    await vi.advanceTimersByTimeAsync(1)
    expect(await operation).toEqual({ status: 'cancelled' })
    expect(getAsset()).toMatchObject({ variation_token: null, variation_started_at: null, variation_attempts: 0 })
    expect(state.edit).not.toHaveBeenCalled()

    const next = ensureVariation(getAsset())
    expect(getAsset().variation_token).toBeTruthy()
    expect(getAsset().variation_token).not.toBe(oldToken)
    expect((await next).status).toBe('created')
    const committed = getAsset()
    hash.resolve(digest(state.files.get(source)!))
    await flush()
    expect(getAsset()).toEqual(committed)
    expect(state.edit).toHaveBeenCalledOnce()
    expect(variants()).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never clears a successor lease when an expired owner times out or finishes late', async () => {
    const firstHash = deferred<string>()
    const secondHash = deferred<string>()
    state.digest.mockImplementationOnce(() => firstHash.promise).mockImplementationOnce(() => secondHash.promise)
    const first = ensureVariation(getAsset())
    await flush()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    // Simulate another worker reclaiming the expired persisted lease before this timer fires.
    vi.setSystemTime(new Date(Date.now() + 11 * 60_000))
    const second = ensureVariation(getAsset())
    const successorToken = getAsset().variation_token
    await flush()
    expect(state.digest).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(await first).toEqual({ status: 'cancelled' })
    expect(getAsset().variation_token).toBe(successorToken)
    firstHash.resolve(digest(state.files.get(source)!))
    await flush()
    expect(getAsset().variation_token).toBe(successorToken)
    expect(state.edit).not.toHaveBeenCalled()
    secondHash.resolve(digest(state.files.get(source)!))
    expect((await second).status).toBe('created')
  })

  it.each(['prepare', 'azure', 'fit', 'rename'])('fences late %s output and cleans only its private files after completion', async (phase) => {
    const previous = await create()
    const gate = deferred<void>()
    const target = phase === 'prepare' ? state.prepareEdit : phase === 'azure' ? state.edit
      : phase === 'fit' ? state.prepare : state.rename
    const original = target.getMockImplementation()!
    target.mockImplementationOnce(async (...args) => {
      await gate.promise
      const result = await original(...args)
      if (phase === 'prepare' || phase === 'fit') {
        const file = `${args[1]}/late-prepared.jpg`
        state.files.set(file, Buffer.from('jpeg:late-result'))
        return { path: file, created: true }
      }
      return result
    })
    const old = ensureVariation(getAsset(), { force: true })
    await flush()
    const oldDir = [...state.dirs][0]
    expect(oldDir).toBeTruthy()
    if (phase === 'prepare') expect(state.edit).toHaveBeenCalledTimes(1)
    const editorSignal = phase === 'prepare' ? undefined : state.edit.mock.calls.at(-1)![0].signal as AbortSignal
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    expect(await old).toEqual({ status: 'cancelled' })
    if (editorSignal) expect(editorSignal.aborted).toBe(true)
    expect(state.dirs.has(oldDir)).toBe(true)
    expect(state.rm).not.toHaveBeenCalledWith(oldDir, expect.anything())
    expect(getAsset().variation_token).toBeNull()
    expect(getAsset().variation_attempts).toBe(0)
    expect(variants()).toHaveLength(1)

    const next = await ensureVariation(getAsset(), { force: true })
    expect(next.status).toBe('created')
    if (next.status !== 'created') throw new Error('Expected successor variant')
    const active = getAsset()
    gate.resolve()
    await flush()
    expect(getAsset()).toEqual(active)
    expect(variants()).toHaveLength(2)
    expect(state.dirs.size).toBe(0)
    expect([...state.files.keys()].sort()).toEqual([source, previous, next.path].sort())
    expect(state.unlink).not.toHaveBeenCalledWith(previous)
    expect(state.unlink).not.toHaveBeenCalledWith(next.path)
  })

  it('settles caller cancellation even when the file promise ignores the combined signal', async () => {
    const gate = deferred<string>()
    const controller = new AbortController()
    state.digest.mockImplementationOnce(() => gate.promise)
    const operation = ensureVariation(getAsset(), { signal: controller.signal })
    await flush()
    controller.abort()
    expect(await operation).toEqual({ status: 'cancelled' })
    expect(getAsset().variation_token).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    gate.reject(new Error('Late synthetic IO failure'))
    await flush()
    expect(getAsset().variation_attempts).toBe(0)
    expect(state.edit).not.toHaveBeenCalled()
  })

  it('cleans a directory that mkdtemp only creates after timeout', async () => {
    const gate = deferred<void>()
    const original = state.mkdtemp.getMockImplementation()!
    state.mkdtemp.mockImplementationOnce(async (prefix) => { await gate.promise; return original(prefix) })
    const operation = ensureVariation(getAsset())
    await flush()
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    expect(await operation).toEqual({ status: 'cancelled' })
    expect(getAsset().variation_token).toBeNull()
    gate.resolve()
    await flush()
    expect(state.dirs.size).toBe(0)
    expect(state.copyFile).not.toHaveBeenCalled()
    expect(state.edit).not.toHaveBeenCalled()
  })

  it('retains and reports a committed variant if cleanup itself hangs until the deadline', async () => {
    const gate = deferred<void>()
    const original = state.rm.getMockImplementation()!
    state.rm.mockImplementationOnce(async (...args) => { await gate.promise; return original(...args) })
    const operation = ensureVariation(getAsset())
    await flush()
    expect(variants()).toHaveLength(1)
    const registered = variants()[0] as { path: string }
    const active = getAsset()
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    expect(await operation).toEqual({ status: 'created', path: registered.path })
    gate.resolve()
    await flush()
    expect(getAsset()).toEqual(active)
    expect(state.files.has(registered.path)).toBe(true)
    expect(state.unlink).not.toHaveBeenCalled()
    expect(state.dirs.size).toBe(0)
  })

  it('stops cached verification after its hung read resumes past the deadline', async () => {
    await create()
    const gate = deferred<unknown>()
    state.info.mockImplementationOnce(() => gate.promise)
    const operation = ensureVariation(getAsset())
    await flush()
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    expect(await operation).toEqual({ status: 'cancelled' })
    const calls = state.digest.mock.calls.length
    gate.resolve({ info: { width: 640, height: 480, bytes: 100, format: 'png' }, sha256: 'expired' })
    await flush()
    expect(state.digest).toHaveBeenCalledTimes(calls)
    expect(state.edit).toHaveBeenCalledOnce()
    expect(variants()).toHaveLength(1)
  })
})

describe('DB-only expired variation recovery', () => {
  it('clears only valid expired tokens and retains active variants, attempts, notes, and every file', async () => {
    await create()
    change("variation_token='expired', variation_started_at='2026-01-15T11:30:00Z', variation_attempts=1, note='keep'")
    const insert = state.db.prepare(`INSERT INTO media_assets (id, path, variation_token, variation_started_at)
      VALUES (?, ?, ?, ?)`)
    for (const [id, started] of [
      [2, '2026-01-15T11:29:59Z'], [3, '2026-01-15T11:30:00.001Z'],
      [4, '2026-01-15T12:01:00Z'], [5, null], [6, 'invalid-date'], [7, ''],
    ] as const) insert.run(id, `/synthetic/${id}.jpg`, `token-${id}`, started)
    insert.run(8, '/synthetic/8.jpg', null, '2026-01-15T11:00:00Z')
    const before = getAsset()
    const history = variants()
    const files = new Map(state.files)
    const preserved = [3, 4, 5, 6, 7, 8].map(getAsset)
    vi.clearAllMocks()

    expect(recoverStuckVariations()).toBe(2)
    expect(getAsset()).toEqual({ ...before, variation_token: null, variation_started_at: null })
    expect(getAsset(2)).toMatchObject({ variation_token: null, variation_started_at: null })
    expect([3, 4, 5, 6, 7, 8].map(getAsset)).toEqual(preserved)
    expect(recoverStuckVariations()).toBe(0)
    expect(variants()).toEqual(history)
    expect(state.files).toEqual(files)
    for (const operation of [state.realpath, state.stat, state.digest, state.mkdir, state.mkdtemp,
      state.copyFile, state.rename, state.unlink, state.rm, state.edit, state.blocked]) {
      expect(operation).not.toHaveBeenCalled()
    }
  })

  it('limits recovery to the requested asset without touching other expired leases', () => {
    change("variation_token='old-1', variation_started_at='2026-01-15T11:00:00Z'")
    state.db.prepare(`INSERT INTO media_assets (id, path, variation_token, variation_started_at)
      VALUES (2, '/synthetic/2.jpg', 'old-2', '2026-01-15T11:00:00Z')`).run()
    expect(recoverStuckVariations(999)).toBe(0)
    expect(recoverStuckVariations(1)).toBe(1)
    expect(getAsset(2).variation_token).toBe('old-2')
    expect(recoverStuckVariations(1)).toBe(0)
    expect(recoverStuckVariations(2)).toBe(1)
  })

  it('fences an old live owner after recovery without clearing its successor lease', async () => {
    const previous = await create()
    const started = Date.now()
    const oldGate = deferred<void>()
    const originalEdit = state.edit.getMockImplementation()!
    state.edit.mockImplementationOnce(async (opts) => { await oldGate.promise; return originalEdit(opts) })
    const old = ensureVariation(getAsset(), { force: true })
    await flush()
    const oldToken = getAsset().variation_token
    vi.setSystemTime(new Date(Date.now() + DEADLINE_MS + 1))
    expect(recoverStuckVariations(1)).toBe(1)
    expect(getAsset().variation_token).toBeNull()
    expect(state.files.has(previous)).toBe(true)
    // Token invalidation, not just elapsed wall-clock time, must fence the old continuation.
    vi.setSystemTime(new Date(started + 60_000))

    const nextHash = deferred<string>()
    state.digest.mockImplementationOnce(() => nextHash.promise)
    const next = ensureVariation(getAsset(), { force: true })
    const nextToken = getAsset().variation_token
    expect(nextToken).not.toBe(oldToken)
    expect(recoverStuckVariations()).toBe(0)
    await flush()
    oldGate.resolve()
    expect(await old).toEqual({ status: 'cancelled' })
    expect(getAsset().variation_token).toBe(nextToken)
    expect(variants()).toHaveLength(1)
    expect(state.files.has(previous)).toBe(true)
    nextHash.resolve(digest(state.files.get(source)!))
    const result = await next
    if (result.status !== 'created') throw new Error('Expected successor variant')
    expect(variants()).toHaveLength(2)
    expect([...state.files.keys()].sort()).toEqual([source, previous, result.path].sort())
    expect(state.dirs.size).toBe(0)
  })
})

describe('cache containment and pre-payment source checks', () => {
  it.each([
    '/outside/variant.png', '/synthetic/generated-other/variant.png',
    '/synthetic/generated/../../outside/variant.png', '/synthetic/generated/.variant-1-private/result.png',
  ])('rejects registered paths outside the final generated directory: %s', async (file) => {
    const original = await create()
    state.files.set(file, state.files.get(original)!)
    state.db.prepare('UPDATE media_variants SET path=?').run(file)
    state.digest.mockClear()
    expect(await variationPath(source)).toBeNull()
    expect(state.digest).not.toHaveBeenCalled()
    expect(state.realpath).not.toHaveBeenCalledWith(file)
    expect(state.edit).toHaveBeenCalledOnce()
  })

  it.each(['source', 'variant'])('rejects a %s symlink escape before hashing bytes', async (which) => {
    const file = await create()
    state.realpaths.set(which === 'source' ? source : file, '/outside/secret.jpg')
    state.digest.mockClear()
    expect(await variationPath(source)).toBeNull()
    expect(state.digest).not.toHaveBeenCalled()
    expect(state.edit).toHaveBeenCalledOnce()
  })

  it('rejects non-file cache entries', async () => {
    await create()
    state.stat.mockResolvedValueOnce({ isFile: () => false })
    expect(await variationPath(source)).toBeNull()
  })

  it.each([
    "path='/synthetic/moved.jpg'", "kind='video'", "status='used'", "source_sha256='different'",
    "used_by_post_id=42", "deleted_at='deleted'", "screen_state='blocked'", "subject='person'",
  ])('rejects cache reads if exact asset fields change: %s', async (mutation) => {
    await create()
    const original = state.digest.getMockImplementation()!
    state.digest.mockImplementationOnce(async (file) => {
      const result = await original(file)
      change(mutation)
      return result
    })
    expect(await variationPath(source)).toBeNull()
    expect(state.edit).toHaveBeenCalledOnce()
  })

  it('rejects a registry row changed during cache decoding', async () => {
    await create()
    const original = state.info.getMockImplementation()!
    state.info.mockImplementationOnce(async (file) => {
      const result = await original(file)
      state.db.exec("UPDATE media_variants SET sha256='changed'")
      return result
    })
    expect(await variationPath(source)).toBeNull()
  })

  it.each(['bytes', 'database', 'protected'])('does not call Azure when %s changes during input preparation', async (mutation) => {
    const original = state.prepareEdit.getMockImplementation()!
    state.prepareEdit.mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      if (mutation === 'bytes') state.files.set(source, Buffer.from('jpeg:replacement'))
      if (mutation === 'database') change("source_sha256='changed'")
      if (mutation === 'protected') state.blocked.mockReturnValue('예약한 글의 본문을 생성 중입니다.')
      return result
    })
    expect(await ensureVariation(getAsset())).toEqual({ status: 'cancelled' })
    expect(state.edit).not.toHaveBeenCalled()
    expect(variants()).toEqual([])
    expect(getAsset().variation_attempts).toBe(0)
    expect(state.dirs.size).toBe(0)
  })

  it('returns a Korean failure reason instead of raw provider or filesystem text', async () => {
    state.edit.mockRejectedValueOnce(new Error('English provider diagnostics'))
    const reason = '사진 변형에 실패했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.'
    expect(await ensureVariation(getAsset())).toEqual({ status: 'failed', reason })
    expect(getAsset().note).toBe(reason)
  })
})

describe('using an original scene photo without AI', () => {
  /** 다시 저장한 사본 — 메타데이터를 뺀 새 파일이 생겼다고 친다 */
  const reencoded = () => state.prepare.mockImplementation(async (file: string, dir: string, opts?: { reencode?: boolean }) => {
    expect(opts).toEqual({ reencode: true })
    const out = path.join(dir, 'fit-copy.jpg')
    state.files.set(out, Buffer.from(`jpeg:clean-copy-of-${path.basename(file)}`))
    return { path: out, created: true }
  })

  it('registers a metadata-free copy as the photo for posting, without calling Azure', async () => {
    change("subject='scene'")
    reencoded()
    const r = await applyOriginalCopy(getAsset())
    expect(r.status).toBe('created')
    expect(state.edit).not.toHaveBeenCalled()
    const [v] = variants() as { path: string; guide: string; asset_id: number }[]
    expect(v).toMatchObject({ asset_id: 1, guide: ORIGINAL_COPY_GUIDE })
    expect(v.path).toMatch(/^\/synthetic\/generated\/inbox\/asset-1-.*-original-.*\.jpg$/)
    expect(state.files.get(v.path)?.toString()).toBe('jpeg:clean-copy-of-source.jpg')
    expect(getAsset()).toMatchObject({ variation_token: null })
    // 등록 경로가 같아 게시 직전 확인(variationPath)도 그대로 통과한다
    expect(await variationPath(source)).toBe(v.path)
    expect([...state.dirs]).toEqual([])
  })

  it('refuses person photos, quarantined photos and photos being varied', async () => {
    change("subject='person'")
    expect(await applyOriginalCopy(getAsset())).toMatchObject({ status: 'skipped', reason: expect.stringContaining('인물 없음 사진만') })
    change("subject='scene', screen_state='blocked'")
    expect(await applyOriginalCopy(getAsset())).toMatchObject({ status: 'skipped', reason: expect.stringContaining('격리') })
    change("screen_state='passed', variation_token='other'")
    expect(await applyOriginalCopy(getAsset())).toMatchObject({ status: 'skipped', reason: expect.stringContaining('변형 중') })
    expect(variants()).toEqual([])
    expect(state.prepare).not.toHaveBeenCalled()
  })
})
