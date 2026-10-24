import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'
import * as studio from '../src/lib/services/studio'
import { deleteJobAction, pollJob, pollJobs, retryGeneration, sendSelectedToInbox, startGeneration } from '../src/app/studio/actions'
import { BROWSER_UPLOAD_MAX_FILE_BYTES } from '../src/lib/media/upload-rules'
import type { EditImageOptions } from '../src/lib/clients/azure-image'

const fake = vi.hoisted(() => ({
  files: new Map<string, Buffer>(), dirs: new Set<string>(), links: new Map<string, string>(),
  read: vi.fn(), write: vi.fn(), open: vi.fn(), mkdir: vi.fn(), unlink: vi.fn(), rm: vi.fn(),
  realpath: vi.fn(), stat: vi.fn(), hash: vi.fn(), info: vi.fn(), prepare: vi.fn(), prepareEdit: vi.fn(),
  edit: vi.fn(), configured: vi.fn(), listModels: vi.fn(), deployments: vi.fn(), log: vi.fn(), preview: vi.fn(),
}))
vi.mock('@/lib/clients/azure-image', () => ({
  editImage: fake.edit, isAzureImageConfigured: fake.configured, listImageModels: fake.listModels, imageDeployments: fake.deployments,
  ContentFilterError: class ContentFilterError extends Error {},
}))
vi.mock('@/lib/clients/media-host', () => ({
  signMediaPath: () => 'synthetic-signature', mediaPreviewUrl: fake.preview,
}))
vi.mock('@/lib/activity-log', () => ({ logWarn: fake.log }))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: fake.hash }))
vi.mock('@/lib/media/upload-rules', async () => import('../src/lib/media/upload-rules'))
vi.mock('@/lib/media/paths', () => ({
  STUDIO_DIR: '/synthetic/studio', STUDIO_SRC_DIR: '/synthetic/studio/_source',
  UPLOAD_DIR: '/synthetic/uploads', GENERATED_DIR: '/synthetic/generated',
  relativeToProject: (file: string) => file.replace('/synthetic/', 'media/'),
  studioFolderPath: (name: string) => name ? `/synthetic/studio/${name}` : '/synthetic/studio',
}))
vi.mock('@/lib/media/spec', () => ({ IMAGE_MAX_BYTES: 8 * 1024 * 1024, IMAGE_MAX_WIDTH: 1440 }))
vi.mock('@/lib/media/image-prep', () => ({
  readImageInfo: fake.info, prepareImage: fake.prepare, prepareForImageEdit: fake.prepareEdit,
  checkImage: (info: { width: number }) => info.width < 320 ? 'Too small' : null,
}))
vi.mock('node:fs/promises', () => ({ default: {
  readFile: fake.read, writeFile: fake.write, open: fake.open, mkdir: fake.mkdir, unlink: fake.unlink, rm: fake.rm,
  realpath: fake.realpath, stat: fake.stat,
} }))

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const sourcePath = '/synthetic/studio/_source/original.jpg'
const sourceBytes = Buffer.from('jpeg:original')
const sourceHash = hash(sourceBytes)
const flush = () => vi.advanceTimersByTimeAsync(0)
const deadline = 20 * 60_000
const rows = (table: string) => db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function job(extra: Partial<studio.CreateJobInput> = {}) {
  return studio.createJob({ sourcePath, sourceName: 'original.jpg', sourceSha256: sourceHash,
    prompt: 'Synthetic prompt', model: 'deployment', quality: 'high', count: 1,
    outDir: '/synthetic/studio/results', ...extra })
}
function completed() {
  const jobId = job()
  const file = `/synthetic/studio/results/selected-${jobId}.png`
  const bytes = Buffer.from('png:selected-normalized')
  fake.files.set(file, bytes)
  db.prepare("UPDATE studio_jobs SET status='done', finished_at=? WHERE id=?").run(new Date().toISOString(), jobId)
  const id = Number(db.prepare('INSERT INTO studio_images (job_id,path,bytes,sha256,position) VALUES (?,?,?,?,0)')
    .run(jobId, file, bytes.length, hash(bytes)).lastInsertRowid)
  return { jobId, id, file, bytes }
}

it('returns the existing retry child after its failed parent was deleted', async () => {
  const parentId = job()
  db.prepare("UPDATE studio_jobs SET status='failed', error='Synthetic failure' WHERE id=?").run(parentId)
  const retry = await studio.retryJob(parentId)
  if (!retry.ok) throw new Error(retry.error)
  await flush()
  expect(await studio.deleteJob(parentId)).toMatchObject({ ok: true })
  expect(studio.getJob(parentId)).toBeUndefined()
  const before = fake.edit.mock.calls.length
  expect(await studio.retryJob(parentId)).toEqual(retry)
  await flush()
  expect(fake.edit).toHaveBeenCalledTimes(before)
  expect(studio.getJob(retry.jobId)).toMatchObject({ retry_of: null })
})
function form(key = randomUUID()) {
  const data = new FormData()
  data.set('request_id', key)
  data.set('image', new File([sourceBytes], 'original.jpg', { type: 'image/jpeg' }))
  data.set('prompt', 'Synthetic prompt')
  data.set('model', 'deployment')
  data.set('quality', 'high')
  data.set('count', '1')
  data.set('folder', 'results')
  return data
}

beforeEach(() => {
  db.pragma('foreign_keys=ON')
  fake.files.clear(); fake.dirs.clear(); fake.links.clear()
  fake.files.set(sourcePath, sourceBytes)
  fake.configured.mockReset().mockReturnValue(true)
  fake.listModels.mockReset().mockRejectedValue(new Error('External GET forbidden'))
  fake.preview.mockReset().mockImplementation((file: string, width?: number, sha?: string) => `${file}?w=${width ?? 'full'}&h=${sha ?? ''}`)
  fake.read.mockReset().mockImplementation(async (file: string) => {
    const bytes = fake.files.get(file)
    if (!bytes) throw Object.assign(new Error('Missing synthetic file'), { code: 'ENOENT' })
    return Buffer.from(bytes)
  })
  fake.write.mockReset().mockImplementation(async (file: string, bytes: Buffer, opts: { flag?: string }) => {
    expect(opts.flag).toBe('wx')
    fake.files.set(file, Buffer.from(bytes))
  })
  fake.open.mockReset().mockImplementation(async (file: string, flag: string) => {
    expect(flag).toBe('wx')
    if (fake.files.has(file)) throw Object.assign(new Error('Synthetic collision'), { code: 'EEXIST' })
    fake.files.set(file, Buffer.alloc(0))
    return { writeFile: (bytes: Buffer) => fake.write(file, bytes, { flag }), close: async () => {} }
  })
  fake.mkdir.mockReset().mockImplementation(async (dir: string) => { fake.dirs.add(dir) })
  fake.unlink.mockReset().mockImplementation(async (file: string) => { fake.files.delete(file) })
  fake.rm.mockReset().mockImplementation(async (dir: string) => {
    for (const file of fake.files.keys()) if (file.startsWith(`${dir}/`)) fake.files.delete(file)
    fake.dirs.delete(dir)
  })
  fake.realpath.mockReset().mockImplementation(async (file: string) => {
    if (!fake.files.has(file) && !fake.dirs.has(file)) throw new Error('Missing synthetic path')
    return fake.links.get(file) ?? file
  })
  fake.stat.mockReset().mockImplementation(async (file: string) => ({ isFile: () => fake.files.has(file), size: fake.files.get(file)?.length }))
  fake.hash.mockReset().mockImplementation(async (file: string) => {
    if (!fake.files.has(file)) throw new Error('Missing synthetic hash input')
    return hash(fake.files.get(file)!)
  })
  fake.info.mockReset().mockImplementation(async (file: string) => {
    const bytes = fake.files.get(file)
    if (!bytes || !/^(jpeg|png):/.test(bytes.toString())) throw new Error('Full synthetic decode failed')
    return { width: 640, height: 480, format: bytes.toString().split(':')[0], bytes: bytes.length }
  })
  fake.prepareEdit.mockReset().mockImplementation(async (file: string) => ({ path: file, created: false }))
  fake.prepare.mockReset().mockImplementation(async (_file: string, dir: string) => {
    const file = `${dir}/normalized-${randomUUID()}.png`
    fake.files.set(file, Buffer.from('png:normalized-final'))
    return { path: file, created: true }
  })
  fake.edit.mockReset().mockImplementation(async (opts: EditImageOptions) => {
    expect(opts.outDir).toMatch(/^\/synthetic\/studio\/results\/\.job-\d+-[a-f0-9-]+$/)
    expect(path.dirname(opts.imagePath)).toBe(opts.outDir)
    const paths = Array.from({ length: opts.n ?? 1 }, (_, i) => `${opts.outDir}/raw-${i}.png`)
    for (const file of paths) fake.files.set(file, Buffer.from('png:raw-unfitted'))
    opts.onWorkSettled?.(Promise.resolve())
    return { path: paths[0], paths, usage: { inputTokens: 10, outputTokens: 20 } }
  })
})

afterEach(() => { vi.unstubAllEnvs() })

describe('Studio browser request identity', () => {
  it('stops a timed-out source inspection without dispatching late paid work', async () => {
    const blocked = deferred<{ width: number; height: number; format: string; bytes: number }>()
    fake.info.mockReturnValueOnce(blocked.promise)
    let result: Awaited<ReturnType<typeof startGeneration>> | undefined
    const submission = startGeneration(null, form()).then((value) => { result = value })
    try {
      await flush()
      await vi.advanceTimersByTimeAsync(60_001)
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('시간') })
      expect(fake.edit).not.toHaveBeenCalled()
      expect(rows('studio_jobs')).toHaveLength(0)
    } finally {
      blocked.resolve({ width: 640, height: 480, format: 'jpeg', bytes: sourceBytes.length })
      await submission
      await flush()
    }
    expect(fake.edit).not.toHaveBeenCalled()
    expect(rows('studio_jobs')).toHaveLength(0)
    expect([...fake.files.keys()]).toEqual([sourcePath])
  })

  it('keeps source admission occupied until timed-out native work really settles', async () => {
    const one = deferred<{ width: number; height: number; format: string; bytes: number }>()
    const two = deferred<{ width: number; height: number; format: string; bytes: number }>()
    fake.info.mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise)
    const first = startGeneration(null, form())
    const second = startGeneration(null, form())
    try {
      await flush()
      expect(await startGeneration(null, form())).toMatchObject({ ok: false })
      expect(fake.write).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(60_001)
      expect(await startGeneration(null, form())).toMatchObject({ ok: false })
      expect(fake.write).toHaveBeenCalledTimes(2)
    } finally {
      const info = { width: 640, height: 480, format: 'jpeg', bytes: sourceBytes.length }
      one.resolve(info); two.resolve(info)
      await Promise.all([first, second])
      await flush()
    }
    expect(fake.edit).not.toHaveBeenCalled()
    expect(await startGeneration(null, form())).toMatchObject({ ok: true })
    await flush()
    expect(fake.edit).toHaveBeenCalledTimes(1)
  })

  it('does not write after an exclusive source open finishes beyond the submission deadline', async () => {
    const blocked = deferred<void>()
    const ordinaryOpen = fake.open.getMockImplementation()!
    fake.open.mockImplementationOnce(async (...args: unknown[]) => { await blocked.promise; return ordinaryOpen(...args) })
    let result: Awaited<ReturnType<typeof startGeneration>> | undefined
    const submission = startGeneration(null, form()).then((value) => { result = value })
    try {
      await flush()
      await vi.advanceTimersByTimeAsync(60_001)
      expect(result).toMatchObject({ ok: false })
    } finally {
      blocked.resolve()
      await submission
      await flush()
    }
    expect(fake.write).not.toHaveBeenCalled()
    expect(fake.edit).not.toHaveBeenCalled()
    expect([...fake.files.keys()]).toEqual([sourcePath])
  })
  it('requires a stable UUID before any buffering or source IO', async () => {
    const data = form()
    data.delete('request_id')
    expect(await startGeneration(null, data)).toMatchObject({ ok: false, message: expect.stringContaining('UUID') })
    expect(fake.write).not.toHaveBeenCalled()
    expect(rows('studio_jobs')).toHaveLength(0)
  })

  it('rejects >20MB before arrayBuffer, even though the file extension is valid', async () => {
    const data = form()
    const file = data.get('image') as File
    Object.defineProperty(file, 'size', { value: BROWSER_UPLOAD_MAX_FILE_BYTES + 1 })
    const buffer = vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('Must not buffer'))
    expect(await startGeneration(null, data)).toMatchObject({ ok: false, message: expect.stringContaining('20MB') })
    expect(buffer).not.toHaveBeenCalled()
    expect(fake.mkdir).not.toHaveBeenCalled()
    buffer.mockRestore()
  })

  it('rejects empty, disguised and corrupt sources without registering a job', async () => {
    for (const [name, bytes] of [['empty.jpg', ''], ['fake.jpg', 'png:wrong-extension'], ['broken.png', 'truncated']]) {
      const data = form()
      data.set('image', new File([bytes], name))
      expect((await startGeneration(null, data)).ok).toBe(false)
    }
    expect(rows('studio_jobs')).toHaveLength(0)
    expect(fake.edit).not.toHaveBeenCalled()
    expect([...fake.files.keys()]).toEqual([sourcePath])
  })

  it('returns the existing job without saving again or starting another paid edit', async () => {
    const data = form()
    const first = await startGeneration(null, data)
    await flush()
    const writes = fake.write.mock.calls.length
    expect(first.ok).toBe(true)
    expect(await startGeneration(null, data)).toMatchObject({ ok: true, jobId: first.jobId })
    await flush()
    expect(fake.write).toHaveBeenCalledTimes(writes)
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect(studio.getJob(first.jobId!)?.source_sha256).toBe(sourceHash)
    expect(studio.getJob(first.jobId!)?.request_fingerprint).toMatch(/^[a-f0-9]{64}$/)
  })

  it.each(['prompt', 'model', 'quality', 'count', 'folder', 'image'])('fingerprints %s and clearly rejects reuse with different content', async (field) => {
    const data = form()
    await startGeneration(null, data)
    await flush()
    const writes = fake.write.mock.calls.length
    if (field === 'image') data.set(field, new File(['jpeg:changed-content'], 'original.jpg'))
    else data.set(field, ({ quality: 'low', count: '2' } as Record<string, string>)[field] ?? 'changed')
    expect(await startGeneration(null, data)).toMatchObject({ ok: false, message: expect.stringContaining('다른 내용') })
    expect(fake.write).toHaveBeenCalledTimes(writes)
    expect(rows('studio_jobs')).toHaveLength(1)
  })

  it('arbitrates concurrent duplicate submissions with UNIQUE and cleans only the losing source', async () => {
    const key = randomUUID()
    const [a, b] = await Promise.all([startGeneration(null, form(key)), startGeneration(null, form(key))])
    await flush()
    expect(a).toMatchObject({ ok: true, jobId: b.jobId })
    expect(rows('studio_jobs')).toHaveLength(1)
    expect(fake.edit).toHaveBeenCalledTimes(1)
    const retained = studio.getJob(a.jobId!)!.source_path
    const writes = fake.write.mock.calls.filter(([file]) => file.startsWith('/synthetic/studio/_source/'))
    expect(writes).toHaveLength(2)
    expect(writes[0][0]).not.toBe(writes[1][0])
    expect(fake.files.has(retained)).toBe(true)
    for (const [file] of writes) if (file !== retained) expect(fake.files.has(file)).toBe(false)
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
  })

  it('rejects a concurrent key collision with different payload and preserves only the winner', async () => {
    const key = randomUUID()
    const a = form(key)
    const b = form(key)
    b.set('prompt', 'Different prompt')
    const results = await Promise.all([startGeneration(null, a), startGeneration(null, b)])
    await flush()
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.find((result) => !result.ok)?.message).toContain('다른 내용')
    expect(rows('studio_jobs')).toHaveLength(1)
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect([...fake.files.keys()].filter((file) => file.startsWith('/synthetic/studio/_source/'))).toHaveLength(2)
  })

  it('resolves a previous request even if Azure configuration is removed, but rejects new work', async () => {
    const data = form()
    const result = await startGeneration(null, data)
    await flush()
    fake.configured.mockReturnValue(false)
    expect(await startGeneration(null, data)).toMatchObject({ ok: true, jobId: result.jobId })
    expect((await startGeneration(null, form())).ok).toBe(false)
    expect(fake.edit).toHaveBeenCalledTimes(1)
  })

  it('retains a request tombstone after deletion and never charges or saves that UUID again', async () => {
    const data = form()
    const first = await startGeneration(null, data)
    await flush()
    const receipt = rows('studio_requests')[0]
    expect(receipt).toMatchObject({ request_key: data.get('request_id'), job_id: first.jobId,
      request_fingerprint: studio.getJob(first.jobId!)!.request_fingerprint, deleted_at: null })
    expect((await studio.deleteJob(first.jobId!)).ok).toBe(true)
    expect(rows('studio_requests')).toEqual([{ ...receipt, deleted_at: expect.any(String) }])
    expect(Date.parse(rows('studio_requests')[0].deleted_at as string)).toBe(Date.now())
    const writes = fake.write.mock.calls.length
    expect(await startGeneration(null, data)).toMatchObject({ ok: false, message: expect.stringContaining('이미 삭제된') })
    await flush()
    expect(fake.write).toHaveBeenCalledTimes(writes)
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect(rows('studio_jobs')).toEqual([])
  })

  it('blocks a late concurrent creation after the winning job has already been deleted', async () => {
    const gate = deferred<void>()
    const inspect = fake.info.getMockImplementation()!
    fake.info.mockImplementationOnce(async (file: string) => {
      const info = await inspect(file)
      await gate.promise
      return info
    })
    const key = randomUUID()
    const late = startGeneration(null, form(key))
    await flush()
    const winner = await startGeneration(null, form(key))
    await flush()
    expect(winner.ok).toBe(true)
    expect((await studio.deleteJob(winner.jobId!)).ok).toBe(true)
    const receipt = rows('studio_requests')[0]
    gate.resolve()
    expect(await late).toMatchObject({ ok: false, message: expect.stringContaining('이미 삭제된') })
    await flush()
    expect(rows('studio_jobs')).toEqual([])
    expect(rows('studio_requests')).toEqual([receipt])
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect([...fake.files.keys()]).toEqual([sourcePath])
  })

  it('atomically creates receipts and keeps null-fingerprint internal duplicates on the original source', async () => {
    const id = job({ requestKey: 'internal', requestFingerprint: null })
    const original = studio.getJob(id)
    expect(job({ requestKey: 'internal', sourcePath: '/synthetic/studio/_source/different.jpg' })).toBe(id)
    expect(studio.getJob(id)).toEqual(original)
    expect(rows('studio_requests')).toEqual([{ request_key: 'internal', request_fingerprint: null, job_id: id, deleted_at: null }])
    expect(() => job({ requestKey: 'internal', requestFingerprint: 'different' })).toThrow('다른 내용')
    db.prepare("UPDATE studio_jobs SET status='failed' WHERE id=?").run(id)
    expect((await studio.deleteJob(id)).ok).toBe(true)
    expect(() => job({ requestKey: 'internal' })).toThrow('이미 삭제된')
    expect(rows('studio_jobs')).toEqual([])
    expect(fake.edit).not.toHaveBeenCalled()
  })

  it('rolls back a newly inserted job if the durable receipt UNIQUE constraint rejects it', () => {
    db.exec(`CREATE TRIGGER competing_receipt AFTER INSERT ON studio_jobs WHEN NEW.request_key IS NOT NULL
      BEGIN INSERT INTO studio_requests (request_key, request_fingerprint, job_id)
        VALUES (NEW.request_key, NEW.request_fingerprint, NEW.id); END`)
    expect(() => job({ requestKey: 'receipt-collision' })).toThrow(/UNIQUE/)
    expect(rows('studio_jobs')).toEqual([])
    expect(rows('studio_requests')).toEqual([])
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
  })

  it.each(['EEXIST', 'EACCES'])('never assumes ownership when exclusive open fails (%s)', async (code) => {
    fake.open.mockImplementationOnce(async (file: string) => {
      fake.files.set(file, Buffer.from('jpeg:other-owner'))
      throw Object.assign(new Error('api-key=synthetic-secret'), { code })
    })
    const result = await startGeneration(null, form())
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('synthetic-secret')
    expect(fake.unlink).not.toHaveBeenCalled()
    expect(rows('studio_jobs')).toHaveLength(0)
  })
})

describe('Studio token-owned workflow', () => {
  it('CAS claims once, normalizes before gallery and atomically registers hashes with done', async () => {
    const id = job({ count: 2 })
    const gate = deferred<{ path: string; created: boolean }>()
    fake.prepare.mockImplementationOnce(() => gate.promise)
    studio.startJob(id); studio.startJob(id)
    expect(studio.getJob(id)).toMatchObject({ status: 'running', run_token: expect.any(String) })
    await flush()
    expect(studio.listImages(id)).toEqual([])
    const file = `${fake.edit.mock.calls[0][0].outDir}/fitted.png`
    fake.files.set(file, Buffer.from('png:final-first'))
    gate.resolve({ path: file, created: true })
    await flush()
    const images = studio.listImages(id)
    expect(images).toHaveLength(2)
    expect(studio.getJob(id)).toMatchObject({ status: 'done', run_token: null, output_tokens: 20 })
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect(fake.prepare).toHaveBeenCalledTimes(2)
    for (const image of images) {
      expect(image.path).not.toContain('.job-')
      expect(image.sha256).toBe(hash(fake.files.get(image.path)!))
      expect(fake.files.get(image.path)?.toString()).not.toContain('raw-unfitted')
    }
    expect([...fake.dirs].some((dir) => dir.includes('.job-'))).toBe(false)
  })

  it('keeps internal createJob optional identity fields compatible and pins source on execution', async () => {
    const id = job({ sourceSha256: undefined })
    expect(studio.getJob(id)).toMatchObject({ source_sha256: null, request_key: null })
    studio.startJob(id)
    await flush()
    expect(studio.getJob(id)).toMatchObject({ status: 'done', source_sha256: sourceHash })
  })

  it('rolls back every image and done if any insert fails', async () => {
    const id = job({ count: 2 })
    db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON studio_images WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END")
    studio.startJob(id)
    await flush()
    expect(studio.listImages(id)).toEqual([])
    expect(studio.getJob(id)).toMatchObject({ status: 'failed', run_token: null })
    expect([...fake.files.keys()]).toEqual([sourcePath])
  })

  it('rejects normalized bytes that change while the final decoder is validating them', async () => {
    const inspect = fake.info.getMockImplementation()!
    fake.info.mockImplementation(async (file: string) => {
      const info = await inspect(file)
      if (file.includes('/normalized-')) fake.files.set(file, Buffer.from('png:changed-during-decode'))
      return info
    })
    const id = job()
    studio.startJob(id)
    await flush()
    expect(studio.getJob(id)?.status).toBe('failed')
    expect(studio.listImages(id)).toEqual([])
    expect([...fake.files.keys()]).toEqual([sourcePath])
  })

  it('never exposes a partial SDK response as a completed gallery', async () => {
    const edit = fake.edit.getMockImplementation()!
    fake.edit.mockImplementationOnce((opts: EditImageOptions) => edit({ ...opts, n: 1 }))
    const id = job({ count: 2 })
    studio.startJob(id)
    await flush()
    expect(studio.getJob(id)?.status).toBe('failed')
    expect(studio.listImages(id)).toEqual([])
  })

  it('rechecks source after the last gallery-file IO, immediately before committing', async () => {
    const digest = fake.hash.getMockImplementation()!
    let galleryChecks = 0
    fake.hash.mockImplementation(async (file: string) => {
      const result = await digest(file)
      if (/\/results\/job-/.test(file) && ++galleryChecks === 2) fake.files.set(sourcePath, Buffer.from('jpeg:last-moment-change'))
      return result
    })
    const id = job()
    studio.startJob(id)
    await flush()
    expect(studio.getJob(id)?.status).toBe('failed')
    expect(studio.listImages(id)).toEqual([])
  })

  it.each(['before edit', 'after edit'])('fails closed on exact source changes %s', async (when) => {
    const id = job()
    if (when === 'before edit') fake.prepareEdit.mockImplementationOnce(async (file: string) => {
      fake.files.set(sourcePath, Buffer.from('jpeg:changed'))
      return { path: file }
    })
    else fake.prepare.mockImplementationOnce(async (file: string) => {
      fake.files.set(sourcePath, Buffer.from('jpeg:changed'))
      return { path: file }
    })
    studio.startJob(id)
    await flush()
    expect(studio.getJob(id)?.status).toBe('failed')
    expect(studio.listImages(id)).toEqual([])
    if (when === 'before edit') expect(fake.edit).not.toHaveBeenCalled()
  })

  it('includes hung preprocessing in the 20 minute deadline and never dispatches a late edit', async () => {
    const gate = deferred<{ path: string }>()
    fake.prepareEdit.mockReturnValueOnce(gate.promise)
    const id = job()
    studio.startJob(id)
    await flush()
    const input = fake.prepareEdit.mock.calls[0][0]
    await vi.advanceTimersByTimeAsync(deadline)
    expect(studio.getJob(id)).toMatchObject({ status: 'failed', run_token: null, error: expect.stringContaining('시간초과') })
    expect(fake.rm).not.toHaveBeenCalled()
    gate.resolve({ path: input })
    await flush()
    expect(fake.edit).not.toHaveBeenCalled()
    expect(fake.rm).toHaveBeenCalledTimes(1)
  })

  it('includes hung mkdir in the deadline and cleans its directory only after IO settles', async () => {
    const gate = deferred<void>()
    fake.mkdir.mockImplementationOnce(() => gate.promise)
    const id = job()
    studio.startJob(id)
    await vi.advanceTimersByTimeAsync(deadline)
    expect(studio.getJob(id)?.status).toBe('failed')
    gate.resolve()
    await flush()
    expect(fake.edit).not.toHaveBeenCalled()
    expect(fake.rm).not.toHaveBeenCalled()
  })

  it('bounds late final-file writes too and removes them only after the write settles', async () => {
    const gate = deferred<void>()
    const write = fake.write.getMockImplementation()!
    let final = ''
    fake.write.mockImplementation(async (file: string, bytes: Buffer, opts: { flag: string }) => {
      if (/\/results\/job-/.test(file)) { final = file; await gate.promise }
      return write(file, bytes, opts)
    })
    const id = job()
    studio.startJob(id)
    await flush()
    expect(final).not.toBe('')
    await vi.advanceTimersByTimeAsync(deadline)
    expect(studio.getJob(id)).toMatchObject({ status: 'failed', run_token: null })
    expect(fake.unlink).not.toHaveBeenCalledWith(final)
    gate.resolve()
    await flush()
    expect(fake.unlink).toHaveBeenCalledWith(final)
    expect(fake.files.has(final)).toBe(false)
    expect(studio.listImages(id)).toEqual([])
  })

  it('does not let a lost token complete or clear a successor token', async () => {
    const gate = deferred<{ path: string }>()
    fake.prepareEdit.mockReturnValueOnce(gate.promise)
    const id = job()
    studio.startJob(id)
    await flush()
    const input = fake.prepareEdit.mock.calls[0][0]
    db.prepare("UPDATE studio_jobs SET run_token='successor-token' WHERE id=?").run(id)
    gate.resolve({ path: input })
    await flush()
    expect(studio.getJob(id)).toMatchObject({ status: 'running', run_token: 'successor-token' })
    expect(studio.listImages(id)).toEqual([])
    expect(fake.edit).not.toHaveBeenCalled()
  })

  it('waits for actual SDK IO settlement after timeout; late response after deletion cannot resurrect a job', async () => {
    const sdk = deferred<{ paths: string[]; path: string }>()
    const io = deferred<void>()
    let options!: EditImageOptions
    fake.edit.mockImplementationOnce((opts: EditImageOptions) => { options = opts; opts.onWorkSettled?.(io.promise); return sdk.promise })
    const id = job()
    studio.startJob(id)
    await flush()
    await vi.advanceTimersByTimeAsync(deadline)
    expect(options.signal?.aborted).toBe(true)
    expect(studio.getJob(id)?.status).toBe('failed')
    expect(await studio.deleteJob(id)).toMatchObject({ ok: true })
    const file = `${options.outDir}/late.png`
    fake.files.set(file, Buffer.from('png:late'))
    sdk.resolve({ path: file, paths: [file] })
    await flush()
    expect(fake.rm).not.toHaveBeenCalled()
    expect(studio.getJob(id)).toBeUndefined()
    expect(rows('studio_images')).toEqual([])
    io.resolve()
    await flush()
    expect(fake.rm).toHaveBeenCalledWith(options.outDir, { recursive: true, force: true })
    expect(fake.files.has(file)).toBe(false)
    expect(fake.prepare).not.toHaveBeenCalled()
  })

  it('reaper cancels local ownership, clears lease, and never assumes reboot or auto-runs queued jobs', async () => {
    const gate = deferred<{ paths: string[]; path: string }>()
    fake.edit.mockReturnValueOnce(gate.promise)
    const id = job()
    studio.startJob(id)
    await flush()
    const queued = job()
    db.prepare('UPDATE studio_jobs SET started_at=?,created_at=?').run('2000-01-01', '2000-01-01')
    expect(studio.reapStaleJobs()).toBe(2)
    expect(fake.edit.mock.calls[0][0].signal.aborted).toBe(true)
    for (const jobId of [id, queued]) {
      expect(studio.getJob(jobId)).toMatchObject({ status: 'failed', run_token: null })
      expect(studio.getJob(jobId)!.error).not.toContain('재시작')
    }
    gate.resolve({ path: '/unused', paths: ['/unused'] })
    await flush()
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect(studio.listImages(id)).toEqual([])
  })
})

describe('Explicit retries and safe deletion', () => {
  it('creates one retry child per failed parent, preserving failure, settings, source and partial images', async () => {
    const parent = completed()
    db.prepare("UPDATE studio_jobs SET status='failed', error='old failure' WHERE id=?").run(parent.jobId)
    const [a, b] = await Promise.all([studio.retryJob(parent.jobId), retryGeneration(parent.jobId)])
    expect(a).toMatchObject({ ok: true, jobId: b.jobId })
    await flush()
    expect(rows('studio_jobs')).toHaveLength(2)
    const child = studio.getJob(b.jobId!)!
    expect(child).toMatchObject({ retry_of: parent.jobId, request_key: `retry:${parent.jobId}`, source_path: sourcePath,
      source_sha256: sourceHash, model: 'deployment', quality: 'high', prompt: 'Synthetic prompt' })
    expect(studio.getJob(parent.jobId)).toMatchObject({ status: 'failed', error: 'old failure' })
    expect(studio.listImages(parent.jobId)).toHaveLength(1)
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect(await studio.retryJob(parent.jobId)).toEqual(a)
    expect(fake.edit).toHaveBeenCalledTimes(1)
    db.prepare("UPDATE studio_jobs SET status='failed',error='child failure' WHERE id=?").run(child.id)
    const next = await studio.retryJob(child.id)
    await flush()
    expect(next.ok).toBe(true)
    if (next.ok) expect(studio.getJob(next.jobId)?.retry_of).toBe(child.id)
  })

  it('rejects retry and deletion of active jobs', async () => {
    const id = job()
    expect((await studio.retryJob(id)).ok).toBe(false)
    expect((await studio.deleteJob(id)).ok).toBe(false)
    expect(fake.unlink).not.toHaveBeenCalled()
    expect(fake.edit).not.toHaveBeenCalled()
  })

  it('never recreates a deleted retry child from its failed parent, including a null fingerprint', async () => {
    const parent = job()
    db.prepare("UPDATE studio_jobs SET status='failed',error='original failure' WHERE id=?").run(parent)
    const retry = await studio.retryJob(parent)
    if (!retry.ok) throw new Error('Synthetic retry setup failed')
    await flush()
    expect((await studio.deleteJob(retry.jobId)).ok).toBe(true)
    const receipt = rows('studio_requests')[0]
    expect(receipt).toMatchObject({ request_key: `retry:${parent}`, request_fingerprint: null,
      job_id: retry.jobId, deleted_at: expect.any(String) })
    expect(await retryGeneration(parent)).toMatchObject({ ok: false, message: expect.stringContaining('이미 삭제된') })
    await flush()
    expect(rows('studio_requests')).toEqual([receipt])
    expect(rows('studio_jobs')).toHaveLength(1)
    expect(studio.getJob(parent)).toMatchObject({ status: 'failed', error: 'original failure' })
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
    expect(fake.edit).toHaveBeenCalledTimes(1)
  })

  it('preserves a shared source and retry FK history after deleting a parent', async () => {
    const parent = completed()
    const child = job({ retryOf: parent.jobId })
    expect(await studio.deleteJob(parent.jobId)).toMatchObject({ ok: true, source: false })
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
    expect(studio.getJob(child)?.retry_of).toBeNull()
  })

  it('serializes deletion of different jobs sharing a source, then deletes the final source', async () => {
    const parent = completed()
    const child = completed()
    db.prepare('UPDATE studio_jobs SET retry_of=? WHERE id=?').run(parent.jobId, child.jobId)
    const paused = deferred<void>()
    fake.unlink.mockImplementationOnce(async (file: string) => { await paused.promise; fake.files.delete(file) })
    const deleting = studio.deleteJob(child.jobId)
    try {
      expect(await studio.deleteJob(parent.jobId)).toMatchObject({ ok: false })
      expect(studio.getJob(parent.jobId)?.delete_started_at).toBeNull()
      expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
    } finally { paused.resolve(); await deleting }
    expect(await studio.deleteJob(parent.jobId)).toMatchObject({ ok: true, source: true })
    expect(fake.files.has(sourcePath)).toBe(false)
    expect(rows('studio_jobs')).toHaveLength(0)
  })

  it('blocks new source-sharing jobs while a sibling deletion has pending intent', async () => {
    const parent = completed()
    const child = completed()
    db.prepare("UPDATE studio_jobs SET status='failed' WHERE id=?").run(parent.jobId)
    fake.unlink.mockRejectedValueOnce(new Error('Synthetic deletion failure'))
    expect(await studio.deleteJob(child.jobId)).toMatchObject({ ok: false })
    expect(() => job({ retryOf: parent.jobId })).toThrow('삭제')
    expect(await studio.retryJob(parent.jobId)).toMatchObject({ ok: false })
    expect(await studio.deleteJob(parent.jobId)).toMatchObject({ ok: false })
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
    expect(fake.edit).not.toHaveBeenCalled()
    expect(await studio.deleteJob(child.jobId)).toMatchObject({ ok: true, source: false })
    expect(await studio.deleteJob(parent.jobId)).toMatchObject({ ok: true, source: true })
  })

  it('resumes the oldest interrupted deletion when legacy siblings both retain idle intent', async () => {
    const first = completed()
    const second = completed()
    db.prepare('UPDATE studio_jobs SET delete_started_at=?').run(new Date().toISOString())
    expect(await studio.deleteJob(second.jobId)).toMatchObject({ ok: false })
    expect(await studio.deleteJob(first.jobId)).toMatchObject({ ok: true, source: false })
    expect(await studio.deleteJob(second.jobId)).toMatchObject({ ok: true, source: true })
    expect(fake.files.has(sourcePath)).toBe(false)
  })

  it('keeps the record on IO failure, releases delete lease, and supports retry after partial deletion', async () => {
    const item = completed()
    fake.unlink.mockImplementationOnce(async (file: string) => { fake.files.delete(file) })
      .mockRejectedValueOnce(Object.assign(new Error('Synthetic no permission'), { code: 'EACCES' }))
    expect((await deleteJobAction(item.jobId)).ok).toBe(false)
    expect(studio.getJob(item.jobId)).toMatchObject({ status: 'done', run_token: null,
      delete_started_at: expect.any(String), error: expect.stringContaining('삭제') })
    expect(studio.listImages(item.jobId)).toHaveLength(1)
    expect(await studio.sendToInbox(item.id)).toMatchObject({ ok: false, error: expect.stringContaining('삭제') })
    db.prepare("UPDATE studio_jobs SET status='failed' WHERE id=?").run(item.jobId)
    expect(await studio.retryJob(item.jobId)).toMatchObject({ ok: false, error: expect.stringContaining('삭제') })
    expect(await pollJob(item.jobId)).toMatchObject({ status: 'failed', canRetry: false })
    fake.unlink.mockRejectedValueOnce(Object.assign(new Error('Already removed'), { code: 'ENOENT' }))
    expect(await studio.deleteJob(item.jobId)).toMatchObject({ ok: true })
    expect(studio.getJob(item.jobId)).toBeUndefined()
  })

  it.each(['done', 'failed'])('reaps a crashed %s deletion lease but preserves intent and allows only deletion resume', async (status) => {
    const item = completed()
    const stamp = new Date().toISOString()
    db.prepare('UPDATE studio_jobs SET status=?,run_token=?,delete_started_at=? WHERE id=?')
      .run(status, 'delete:crashed-owner', stamp, item.jobId)
    await vi.advanceTimersByTimeAsync(deadline - 1)
    expect(studio.reapStaleJobs()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pollJob(item.jobId)).toMatchObject({ status, canRetry: false, error: expect.stringContaining('삭제') })
    expect(studio.getJob(item.jobId)).toMatchObject({ run_token: null, delete_started_at: stamp })
    expect(await studio.retryJob(item.jobId)).toMatchObject({ ok: false, error: expect.stringContaining('삭제') })
    expect(await studio.sendToInbox(item.id)).toMatchObject({ ok: false, error: expect.stringContaining('삭제') })
    studio.startJob(item.jobId)
    await flush()
    expect(fake.edit).not.toHaveBeenCalled()
    expect((await studio.deleteJob(item.jobId)).ok).toBe(true)
    expect(studio.getJob(item.jobId)).toBeUndefined()
  })

  it('recovers a legacy delete lease with a missing timestamp without losing deletion intent', () => {
    const item = completed()
    db.prepare("UPDATE studio_jobs SET run_token='delete:legacy' WHERE id=?").run(item.jobId)
    expect(studio.reapStaleJobs()).toBe(1)
    expect(studio.getJob(item.jobId)).toMatchObject({ run_token: null, delete_started_at: expect.any(String) })
  })

  it('prevents a late old deletion from dispatching more IO or changing its new owner or receipt', async () => {
    const item = completed()
    db.prepare("UPDATE studio_jobs SET request_key='deleting',request_fingerprint='fp' WHERE id=?").run(item.jobId)
    db.prepare("INSERT INTO studio_requests (request_key,request_fingerprint,job_id) VALUES ('deleting','fp',?)").run(item.jobId)
    const oldIO = deferred<void>()
    const newIO = deferred<void>()
    fake.unlink.mockImplementationOnce(async (file: string) => { await oldIO.promise; fake.files.delete(file) })
      .mockImplementationOnce(async (file: string) => { await newIO.promise; fake.files.delete(file) })
    const oldDelete = studio.deleteJob(item.jobId)
    const oldToken = studio.getJob(item.jobId)!.run_token
    await vi.advanceTimersByTimeAsync(deadline)
    expect(studio.reapStaleJobs()).toBe(1)
    const newDelete = studio.deleteJob(item.jobId)
    const newOwner = studio.getJob(item.jobId)!
    expect(newOwner.run_token).not.toBe(oldToken)
    oldIO.resolve()
    expect((await oldDelete).ok).toBe(false)
    expect(studio.getJob(item.jobId)).toEqual(newOwner)
    expect(fake.unlink.mock.calls.map(([file]) => file)).toEqual([item.file, item.file])
    expect(rows('studio_requests')[0].deleted_at).toBeNull()
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
    newIO.resolve()
    expect((await newDelete).ok).toBe(true)
    expect(studio.getJob(item.jobId)).toBeUndefined()
    expect(rows('studio_requests')[0]).toMatchObject({ request_key: 'deleting', request_fingerprint: 'fp',
      job_id: item.jobId, deleted_at: expect.any(String) })
  })

  it('rolls back the tombstone if job deletion fails and blocks reuse until deletion succeeds', async () => {
    const id = job({ requestKey: 'delete-transaction' })
    db.prepare("UPDATE studio_jobs SET status='failed' WHERE id=?").run(id)
    db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON studio_jobs BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
    expect((await studio.deleteJob(id)).ok).toBe(false)
    expect(rows('studio_requests')[0].deleted_at).toBeNull()
    expect(studio.getJob(id)).toMatchObject({ delete_started_at: expect.any(String), run_token: null })
    expect(() => job({ requestKey: 'delete-transaction' })).toThrow('삭제')
    expect((await studio.retryJob(id)).ok).toBe(false)
    db.exec('DROP TRIGGER fail_delete')
    expect((await studio.deleteJob(id)).ok).toBe(true)
    expect(rows('studio_requests')[0].deleted_at).not.toBeNull()
  })

  it('refuses parent retry while its existing retry child has pending deletion intent', async () => {
    const parent = job()
    db.prepare("UPDATE studio_jobs SET status='failed' WHERE id=?").run(parent)
    const retry = await studio.retryJob(parent)
    if (!retry.ok) throw new Error('Synthetic retry setup failed')
    await flush()
    fake.unlink.mockRejectedValueOnce(new Error('Synthetic permission failure'))
    expect((await studio.deleteJob(retry.jobId)).ok).toBe(false)
    expect(await studio.retryJob(parent)).toMatchObject({ ok: false, error: expect.stringContaining('삭제') })
    expect(fake.edit).toHaveBeenCalledTimes(1)
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
  })

  it('claims a deletion token across awaits and excludes retry and transfer', async () => {
    const item = completed()
    const gate = deferred<void>()
    fake.unlink.mockReturnValueOnce(gate.promise)
    const deletion = studio.deleteJob(item.jobId)
    expect(studio.getJob(item.jobId)?.run_token).toMatch(/^delete:/)
    expect((await studio.sendToInbox(item.id)).ok).toBe(false)
    expect((await studio.retryJob(item.jobId)).ok).toBe(false)
    expect((await studio.deleteJob(item.jobId)).ok).toBe(false)
    gate.resolve()
    expect((await deletion).ok).toBe(true)
  })

  it('refuses to delete paths outside Studio', async () => {
    const item = completed()
    db.prepare('UPDATE studio_jobs SET source_path=? WHERE id=?').run('/synthetic/inbox/user-photo.jpg', item.jobId)
    expect((await studio.deleteJob(item.jobId)).ok).toBe(false)
    expect(fake.unlink).not.toHaveBeenCalledWith('/synthetic/inbox/user-photo.jpg')
    expect(studio.getJob(item.jobId)).toBeDefined()
  })
})

describe('Studio exact final-variant transfer', () => {
  it('atomically registers original source plus selected immutable final without AI regeneration', async () => {
    const item = completed()
    const result = await studio.sendToInbox(item.id)
    expect(result).toMatchObject({ ok: true, alreadySent: false, archived: false })
    const asset = rows('media_assets')[0]
    const variant = rows('media_variants')[0]
    expect(asset).toMatchObject({ source_sha256: sourceHash, screen_state: 'pending', subject: null,
      active_variant_id: variant.id, import_key: `studio-image:${item.id}`, status: 'inbox' })
    expect(asset.path).toMatch(/^\/synthetic\/uploads\/[a-f0-9-]+\.jpg$/)
    expect(fake.files.get(asset.path as string)).toEqual(sourceBytes)
    expect(variant).toMatchObject({ asset_id: asset.id, source_sha256: sourceHash, sha256: hash(item.bytes) })
    expect(variant.path).toMatch(/^\/synthetic\/generated\/studio-[a-f0-9-]+\.png$/)
    expect(fake.files.get(variant.path as string)).toEqual(item.bytes)
    expect(studio.getImage(item.id)?.sent_asset_id).toBe(asset.id)
    expect(fake.edit).not.toHaveBeenCalled()
    expect(fake.prepare).not.toHaveBeenCalled()
  })

  it('has no partially visible asset while files await validation', async () => {
    const item = completed()
    const gate = deferred<void>()
    fake.mkdir.mockReturnValueOnce(gate.promise)
    const operation = studio.sendToInbox(item.id)
    await flush()
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
    expect(studio.getImage(item.id)?.sent_asset_id).toBeNull()
    gate.resolve()
    expect((await operation).ok).toBe(true)
  })

  it('deduplicates concurrent transfer and cleans only its unregistered copies', async () => {
    const item = completed()
    const results = await Promise.all([studio.sendToInbox(item.id), studio.sendToInbox(item.id)])
    expect(results.every((result) => result.ok)).toBe(true)
    if (!results[0].ok || !results[1].ok) throw new Error('Transfer failed')
    expect(results[0].assetId).toBe(results[1].assetId)
    expect(results.map((result) => result.ok && result.alreadySent).sort()).toEqual([false, true])
    expect(rows('media_assets')).toHaveLength(1)
    expect(rows('media_variants')).toHaveLength(1)
    expect([...fake.files.keys()].filter((file) => /\/uploads\/|\/generated\//.test(file))).toHaveLength(2)
    expect(fake.files.get(sourcePath)).toEqual(sourceBytes)
    expect(fake.files.get(item.file)).toEqual(item.bytes)
  })

  it.each(['used', 'archived'])('returns existing %s asset as successful alreadySent without IO', async (state) => {
    const item = completed()
    const first = await studio.sendToInbox(item.id)
    expect(first.ok).toBe(true)
    db.exec(state === 'used' ? "UPDATE media_assets SET status='used'" : "UPDATE media_assets SET deleted_at='2026-01-01'")
    const writes = fake.write.mock.calls.length
    const reads = fake.read.mock.calls.length
    const second = await studio.sendToInbox(item.id)
    expect(second).toMatchObject({ ok: true, alreadySent: true, archived: state === 'archived' })
    expect(fake.write).toHaveBeenCalledTimes(writes)
    expect(fake.read).toHaveBeenCalledTimes(reads)
    expect(rows('media_assets')).toHaveLength(1)
  })

  it.each(['inbox', 'used', 'archived'])('confirms a previous %s transfer after Studio deletion without looking up Studio rows', async (status) => {
    const item = completed()
    const first = await studio.sendToInbox(item.id)
    if (!first.ok) throw new Error('Synthetic transfer setup failed')
    if (status === 'used') db.exec("UPDATE media_assets SET status='used'")
    if (status === 'archived') db.exec("UPDATE media_assets SET deleted_at='2026-01-01'")
    expect((await studio.deleteJob(item.jobId)).ok).toBe(true)
    const assets = rows('media_assets')
    const variants = rows('media_variants')
    const files = new Map(fake.files)
    const reads = fake.read.mock.calls.length
    const writes = fake.write.mock.calls.length
    const original = db.prepare.bind(db)
    const prepare = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (/studio_(images|jobs)/.test(sql)) throw new Error('Studio lookup must not precede transfer confirmation')
      return original(sql)
    })
    try {
      expect(await studio.sendToInbox(item.id)).toEqual({ ...first, alreadySent: true, archived: status === 'archived' })
      expect(await sendSelectedToInbox([item.id])).toMatchObject({ ok: true, sentIds: [item.id], failedIds: [] })
    } finally { prepare.mockRestore() }
    expect(rows('media_assets')).toEqual(assets)
    expect(rows('media_variants')).toEqual(variants)
    expect(fake.files).toEqual(files)
    expect(fake.read).toHaveBeenCalledTimes(reads)
    expect(fake.write).toHaveBeenCalledTimes(writes)
  })

  it('refuses a transfer already awaiting IO when deletion fails and releases its token but keeps intent', async () => {
    const item = completed()
    const gate = deferred<void>()
    fake.mkdir.mockReturnValueOnce(gate.promise)
    const transfer = studio.sendToInbox(item.id)
    await flush()
    fake.unlink.mockRejectedValueOnce(new Error('Synthetic permission failure'))
    expect((await studio.deleteJob(item.jobId)).ok).toBe(false)
    expect(studio.getJob(item.jobId)?.run_token).toBeNull()
    gate.resolve()
    expect((await transfer).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
  })

  it.each(['source', 'selected', 'missing hash', 'symlink'])('fails closed on %s identity violation', async (change) => {
    const item = completed()
    if (change === 'source') fake.files.set(sourcePath, Buffer.from('jpeg:changed'))
    if (change === 'selected') fake.files.set(item.file, Buffer.from('png:changed'))
    if (change === 'missing hash') db.prepare('UPDATE studio_images SET sha256=NULL WHERE id=?').run(item.id)
    if (change === 'symlink') fake.links.set(sourcePath, '/outside/user-photo.jpg')
    expect((await studio.sendToInbox(item.id)).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
    expect(fake.write).not.toHaveBeenCalled()
  })

  it('rolls back the asset if variant registration fails and cleans copies', async () => {
    const item = completed()
    db.exec("CREATE TRIGGER fail_variant BEFORE INSERT ON media_variants BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
    expect((await studio.sendToInbox(item.id)).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
    expect(studio.getImage(item.id)?.sent_asset_id).toBeNull()
    expect([...fake.files.keys()].sort()).toEqual([sourcePath, item.file].sort())
  })

  it('cleans both owned copies after a partial final write fails, without creating an asset', async () => {
    const item = completed()
    const write = fake.write.getMockImplementation()!
    fake.write.mockImplementation(async (file: string, bytes: Buffer, opts: { flag: string }) => {
      await write(file, bytes, opts)
      if (file.startsWith('/synthetic/generated/')) throw new Error('Synthetic disk full')
    })
    expect((await studio.sendToInbox(item.id)).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
    expect([...fake.files.keys()].sort()).toEqual([sourcePath, item.file].sort())
  })

  it('rechecks original hashes after asynchronous copy/validation work', async () => {
    const item = completed()
    const inspect = fake.info.getMockImplementation()!
    fake.info.mockImplementation(async (file: string) => {
      const info = await inspect(file)
      if (file.startsWith('/synthetic/generated/')) fake.files.set(sourcePath, Buffer.from('jpeg:changed-after-copy'))
      return info
    })
    expect((await studio.sendToInbox(item.id)).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
    expect([...fake.files.keys()].filter((file) => /\/uploads\/|\/generated\//.test(file))).toEqual([])
  })

  it('rechecks source after the last selected-file IO before transfer registration', async () => {
    const item = completed()
    const digest = fake.hash.getMockImplementation()!
    let selectedChecks = 0
    fake.hash.mockImplementation(async (file: string) => {
      const result = await digest(file)
      if (file === item.file && ++selectedChecks === 2) fake.files.set(sourcePath, Buffer.from('jpeg:last-moment-change'))
      return result
    })
    expect((await studio.sendToInbox(item.id)).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
  })

  it.each(['delete', 'image mutation', 'job mutation'])('revalidates DB state after awaits: %s', async (change) => {
    const item = completed()
    const gate = deferred<void>()
    fake.mkdir.mockReturnValueOnce(gate.promise)
    const operation = studio.sendToInbox(item.id)
    await flush()
    if (change === 'delete') expect((await studio.deleteJob(item.jobId)).ok).toBe(true)
    if (change === 'image mutation') db.prepare('UPDATE studio_images SET sha256=? WHERE id=?').run('changed', item.id)
    if (change === 'job mutation') db.prepare("UPDATE studio_jobs SET status='failed' WHERE id=?").run(item.jobId)
    gate.resolve()
    expect((await operation).ok).toBe(false)
    expect(rows('media_assets')).toEqual([])
    expect(rows('media_variants')).toEqual([])
  })

  it('preserves transferred source, variant and posted history independently of Studio deletion', async () => {
    const item = completed()
    await studio.sendToInbox(item.id)
    const asset = rows('media_assets')[0]
    const variant = rows('media_variants')[0]
    db.prepare("INSERT INTO posts (type, status, text, media_type) VALUES ('post', 'published', 'synthetic history', 'IMAGE')").run()
    const postId = rows('posts')[0].id
    db.prepare('INSERT INTO post_media (post_id,asset_id,variant_id,kind,local_path,generated_path,source_sha256,media_sha256,position) VALUES (?,?,?,?,?,?,?,?,0)')
      .run(postId, asset.id, variant.id, 'image', asset.path, variant.path, sourceHash, variant.sha256)
    const history = rows('post_media')
    expect((await studio.deleteJob(item.jobId)).ok).toBe(true)
    expect(rows('post_media')).toEqual(history)
    expect(rows('media_assets')).toEqual([asset])
    expect(rows('media_variants')).toEqual([variant])
    expect(fake.files.get(asset.path as string)).toEqual(sourceBytes)
    expect(fake.files.get(variant.path as string)).toEqual(item.bytes)
  })
})

describe('Studio action contracts and read-only entry points', () => {
  it('models read only configured deployment names, without an external GET', async () => {
    fake.deployments.mockReturnValue(['configured-a', 'configured-b'])
    expect(await studio.availableModels()).toEqual({ error: null, models: [
      { deployment: 'configured-a', model: 'configured-a' }, { deployment: 'configured-b', model: 'configured-b' },
    ] })
    expect(fake.listModels).not.toHaveBeenCalled()
    expect(fake.edit).not.toHaveBeenCalled()
  })

  it('polling reaps stale jobs and returns expanded metadata plus hash-bound preview/full URLs', async () => {
    const item = completed()
    const snapshot = await pollJob(item.jobId)
    expect(snapshot).toMatchObject({ model: 'deployment', quality: 'high', prompt: 'Synthetic prompt',
      createdAt: expect.any(String), startedAt: null, finishedAt: expect.any(String), retryOf: null, canRetry: false,
      source: { name: 'original.jpg', fullUrl: expect.stringContaining(sourceHash) },
      images: [{ id: item.id, sent: false, fullUrl: expect.stringContaining(hash(item.bytes)) }],
      download: { token: 'synthetic-signature' } })
    const id = job()
    db.prepare("UPDATE studio_jobs SET created_at='2000-01-01' WHERE id=?").run(id)
    expect(await pollJob(id)).toMatchObject({ status: 'failed', canRetry: true, error: expect.stringContaining('중단') })
    expect(fake.edit).not.toHaveBeenCalled()
    expect(await pollJob(999)).toBeNull()
    expect(await pollJobs([item.jobId, item.jobId, 999])).toHaveLength(1)
    await expect(pollJobs(Array(21).fill(item.jobId))).rejects.toMatchObject({ code: 'STUDIO_POLL_INVALID_IDS' })
    await expect(pollJobs([NaN])).rejects.toThrow()
  })

  it('throws a safe poll error instead of falsely reporting a missing job', async () => {
    const item = completed()
    fake.preview.mockImplementationOnce(() => { throw new Error('Authorization: Bearer synthetic-secret') })
    await expect(pollJob(item.jobId)).rejects.toMatchObject({ code: 'STUDIO_POLL_FAILED', message: expect.not.stringContaining('synthetic-secret') })
  })

  it('deduplicates selected IDs, reports partial failures, and validates max8 and integer IDs', async () => {
    const item = completed()
    const result = await sendSelectedToInbox([item.id, item.id, 999])
    expect(result).toMatchObject({ ok: false, sentIds: [item.id], failedIds: [999], message: expect.stringContaining('1개 실패') })
    expect(rows('media_assets')).toHaveLength(1)
    expect((await sendSelectedToInbox(Array.from({ length: 9 }, (_, i) => i + 1))).ok).toBe(false)
    expect((await sendSelectedToInbox([NaN])).ok).toBe(false)
    expect((await sendSelectedToInbox([])).ok).toBe(false)
    expect((await sendSelectedToInbox([item.id])).ok).toBe(true)
  })

  it('continues sequentially when one selected transfer throws', async () => {
    const first = completed()
    const second = completed()
    const original = studio.sendToInbox
    const send = vi.spyOn(studio, 'sendToInbox').mockImplementation(async (id) => {
      if (id === first.id) throw new Error('api-key=synthetic-secret')
      return original(id)
    })
    try {
      const result = await sendSelectedToInbox([first.id, second.id])
      expect(result).toMatchObject({ ok: false, sentIds: [second.id], failedIds: [first.id] })
      expect(JSON.stringify(result)).not.toContain('synthetic-secret')
      expect(send.mock.calls.map(([id]) => id)).toEqual([first.id, second.id])
    } finally { send.mockRestore() }
  })
})
