import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { logWarn } from '@/lib/activity-log'
import { ContentFilterError, editImage, isAzureImageConfigured, type ImageModel, type ImageQuality } from '@/lib/clients/azure-image'
import { signMediaPath } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { checkImage, prepareForImageEdit, prepareImage, readImageInfo } from '@/lib/media/image-prep'
import { GENERATED_DIR, STUDIO_DIR, STUDIO_SRC_DIR, UPLOAD_DIR } from '@/lib/media/paths'
import { IMAGE_MAX_BYTES, IMAGE_MAX_WIDTH } from '@/lib/media/spec'
import { nowIso } from '@/lib/time'

export const MIN_COUNT = 1
export const MAX_COUNT = 8
export const DOWNLOAD_TTL_SEC = 12 * 60 * 60
const WORKFLOW_MS = 20 * 60_000
const SOURCE_VALIDATION_MS = 60_000
const MAX_SOURCE_OPERATIONS = 2
let activeSources = 0
const INTERRUPTED = '생성이 중단되었거나 시간초과되었습니다. 확인 후 명시적으로 다시 시도해 주세요.'
const DELETE_PENDING = '삭제가 중단되었거나 완료되지 않았습니다. 생성 재시도나 전송 대신 삭제를 다시 시도해 주세요.'
const REQUEST_DELETED = '이미 삭제된 생성 요청입니다. 새 요청 ID로 원본을 다시 업로드해 주세요.'
const owners = new Map<string, AbortController>()

export type StudioJobStatus = 'queued' | 'running' | 'done' | 'failed'
export type StudioJobRow = {
  id: number; status: StudioJobStatus; source_path: string; source_name: string
  prompt: string; model: string; quality: ImageQuality; count: number; out_dir: string
  error: string | null; input_tokens: number | null; output_tokens: number | null
  created_at: string; started_at: string | null; finished_at: string | null
  run_token: string | null; request_key: string | null; request_fingerprint: string | null
  source_sha256: string | null; retry_of: number | null; delete_started_at: string | null
}
export type StudioImageRow = {
  id: number; job_id: number; path: string; bytes: number | null; position: number
  sent_asset_id: number | null; created_at: string; sha256: string | null
}

/** Configuration only: rendering a page never probes Azure or starts paid work. */
export async function availableModels(): Promise<{ models: ImageModel[]; error: string | null }> {
  const names = [...new Set([process.env.AZURE_OPENAI_DEPLOYMENT, process.env.AZURE_OPENAI_DEPLOYMENT_2]
    .map((name) => name?.trim()).filter((name): name is string => !!name))]
  return { models: names.map((deployment) => ({ deployment, model: deployment })), error: null }
}

export function getJob(id: number): StudioJobRow | undefined {
  return getDb().prepare('SELECT * FROM studio_jobs WHERE id=?').get(id) as StudioJobRow | undefined
}
export function listJobs(limit = 20): StudioJobRow[] {
  return getDb().prepare('SELECT * FROM studio_jobs ORDER BY id DESC LIMIT ?').all(limit) as StudioJobRow[]
}
export function listImages(jobId: number): StudioImageRow[] {
  return getDb().prepare('SELECT * FROM studio_images WHERE job_id=? ORDER BY position').all(jobId) as StudioImageRow[]
}
export function getImage(id: number): StudioImageRow | undefined {
  return getDb().prepare('SELECT * FROM studio_images WHERE id=?').get(id) as StudioImageRow | undefined
}
export function jobCostUsd(job: StudioJobRow): number | null {
  // The historical rate is not a verified price for newer deployments.
  return job.model !== 'gpt-image-2' || job.output_tokens === null ? null : job.output_tokens * 30 / 1_000_000
}
export function studioDownloadMessage(jobId: number): string { return `studio-job:${jobId}` }
export function studioDownloadToken(jobId: number): { expires: number; token: string } {
  const expires = Math.floor(Date.now() / 1000) + DOWNLOAD_TTL_SEC
  return { expires, token: signMediaPath(studioDownloadMessage(jobId), expires) }
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const inside = (file: string, dir: string) => path.resolve(file).startsWith(path.resolve(dir) + path.sep)

async function verifyFile(file: string, hash: string, check = () => {}, dir = STUDIO_DIR): Promise<void> {
  check()
  if (!inside(file, dir)) throw new Error('Invalid media path')
  const real = await fs.realpath(file)
  check()
  if (!inside(real, dir)) throw new Error('Invalid media link')
  const stat = await fs.stat(file)
  check()
  if (!stat.isFile() || await fileDigest(file) !== hash) throw new Error('Media identity changed')
  check()
}

async function verifyImage(file: string, final = false): Promise<'jpg' | 'png'> {
  // readImageInfo fully decodes, rather than trusting extension or metadata alone.
  const info = await readImageInfo(file)
  const ext = path.extname(file).toLowerCase()
  if (checkImage(info) || !['jpeg', 'png'].includes(info.format) ||
      !(info.format === 'jpeg' ? ['.jpg', '.jpeg'] : ['.png']).includes(ext) ||
      (final && (info.bytes > IMAGE_MAX_BYTES || info.width > IMAGE_MAX_WIDTH))) {
    throw new Error('Invalid image format or dimensions')
  }
  return info.format === 'jpeg' ? 'jpg' : 'png'
}

async function removeOwn(file: string): Promise<void> {
  await fs.unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') logWarn('studio', '임시 파일 정리에 실패했습니다.')
  })
}

async function writeExclusive(file: string, bytes: Buffer, onCreated: () => void, check = () => {}): Promise<void> {
  check()
  const handle = await fs.open(file, 'wx')
  onCreated()
  try {
    check()
    await handle.writeFile(bytes)
    check()
  } finally { await handle.close() }
}

export async function saveSource(originalName: string, bytes: Buffer): Promise<{ path: string; name: string; sha256: string }> {
  if (activeSources >= MAX_SOURCE_OPERATIONS) {
    throw Object.assign(new Error('원본 검사 작업이 진행 중입니다. 완료된 뒤 다시 시도하세요.'), { code: 'STUDIO_SOURCE_BUSY' })
  }
  activeSources++
  const dest = path.join(STUDIO_SRC_DIR, `${randomUUID()}${path.extname(originalName).toLowerCase()}`)
  const deadline = Date.now() + SOURCE_VALIDATION_MS
  let expired = false
  const timeoutError = () => Object.assign(new Error('원본 검사 제한 시간을 초과했습니다. 남은 파일 처리가 끝난 뒤 다시 시도하세요.'), { code: 'STUDIO_SOURCE_TIMEOUT' })
  const check = () => {
    if (expired || Date.now() >= deadline) throw timeoutError()
  }
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(timeoutError()) }, SOURCE_VALIDATION_MS)
  })
  const work = (async () => {
    let owned = false
    try {
      check()
      await fs.mkdir(STUDIO_SRC_DIR, { recursive: true })
      check()
      await writeExclusive(dest, bytes, () => { owned = true }, check)
      check()
      await verifyImage(dest)
      check()
      const sha256 = digest(bytes)
      await verifyFile(dest, sha256, check)
      check()
      return { path: dest, name: path.basename(originalName), sha256 }
    } catch (error) {
      // A timed-out caller must not remove a file while its writer/decoder is still using it.
      if (owned) await removeOwn(dest)
      throw error
    }
  })()
  const settled = () => { clearTimeout(timer); activeSources-- }
  void work.then(settled, settled)
  // Admission stays occupied until actual work and cleanup settle, not merely until this response ends.
  return Promise.race([work, timeout])
}

export type CreateJobInput = {
  sourcePath: string; sourceName: string; prompt: string; model: string; quality: ImageQuality
  count: number; outDir: string; requestKey?: string; requestFingerprint?: string | null
  sourceSha256?: string; retryOf?: number
}

/** Optional identity fields preserve the internal createJob contract. No paid work here. */
export function createJob(input: CreateJobInput): number {
  const db = getDb()
  return db.transaction(() => {
    if (input.requestKey !== undefined) {
      const existing = lookupRequest(input.requestKey, input.requestFingerprint ?? null)
      if (existing) {
        if (!existing.ok) throw new Error(existing.error)
        return existing.jobId
      }
    }
    if (db.prepare(`SELECT 1 FROM studio_jobs WHERE source_path=?
      AND (delete_started_at IS NOT NULL OR run_token LIKE 'delete:%') LIMIT 1`).get(input.sourcePath)) {
      throw new Error(DELETE_PENDING)
    }
    const res = db.prepare(`INSERT INTO studio_jobs
      (status, source_path, source_name, prompt, model, quality, count, out_dir, created_at,
        request_key, request_fingerprint, source_sha256, retry_of)
      VALUES ('queued', @sourcePath, @sourceName, @prompt, @model, @quality, @count, @outDir, @createdAt,
        @requestKey, @requestFingerprint, @sourceSha256, @retryOf)`)
      .run({ ...input, count: Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.trunc(input.count))),
        createdAt: nowIso(), requestKey: input.requestKey ?? null, requestFingerprint: input.requestFingerprint ?? null,
        sourceSha256: input.sourceSha256 ?? null, retryOf: input.retryOf ?? null })
    const jobId = Number(res.lastInsertRowid)
    if (input.requestKey !== undefined) {
      // This unique receipt outlives the job. A collision must roll back the new job too.
      db.prepare('INSERT INTO studio_requests (request_key, request_fingerprint, job_id) VALUES (?, ?, ?)')
        .run(input.requestKey, input.requestFingerprint ?? null, jobId)
    }
    return jobId
  }).immediate()
}

export type JobResult = { ok: true; jobId: number } | { ok: false; error: string }

function lookupRequest(key: string, fingerprint: string | null): JobResult | undefined {
  const receipt = getDb().prepare('SELECT * FROM studio_requests WHERE request_key=?').get(key) as
    { request_fingerprint: string | null; job_id: number; deleted_at: string | null } | undefined
  if (!receipt) return undefined
  const job = getJob(receipt.job_id)
  if (receipt.deleted_at !== null || !job) return { ok: false, error: REQUEST_DELETED }
  if (receipt.request_fingerprint !== fingerprint) {
    return { ok: false, error: '같은 요청 ID에 다른 내용이 전달되었습니다. 새 요청 ID로 다시 시도하세요.' }
  }
  if (job.delete_started_at !== null) return { ok: false, error: DELETE_PENDING }
  return { ok: true, jobId: job.id }
}

export async function submitGeneration(input: Omit<CreateJobInput, 'sourcePath' | 'sourceSha256'> & {
  bytes: Buffer; requestKey: string
}): Promise<JobResult> {
  const hash = digest(input.bytes)
  const fingerprint = digest(Buffer.from(JSON.stringify([hash, input.prompt, input.model, input.quality, input.count, input.outDir])))
  const existing = () => lookupRequest(input.requestKey, fingerprint)
  let source: Awaited<ReturnType<typeof saveSource>> | undefined
  try {
    const previous = existing()
    if (previous) return previous
    if (!isAzureImageConfigured()) return { ok: false, error: 'Azure OpenAI 설정을 확인하세요.' }
    source = await saveSource(input.sourceName, input.bytes)
    let jobId: number
    try {
      jobId = createJob({ ...input, sourcePath: source.path, sourceName: source.name,
        sourceSha256: hash, requestFingerprint: fingerprint })
    } catch (error) {
      // The UNIQUE key, not this process's preflight read, arbitrates concurrent requests.
      const winner = existing()
      if (winner) return winner
      throw error
    }
    startJob(jobId)
    return { ok: true, jobId }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'STUDIO_SOURCE_TIMEOUT') return { ok: false, error: '원본 검사 제한 시간을 초과했습니다. 생성은 시작하지 않았습니다. 남은 처리가 끝난 뒤 다시 시도하세요.' }
    if (code === 'STUDIO_SOURCE_BUSY' || code === 'IMAGE_PREP_BUSY') return { ok: false, error: '이미지 검사 작업이 진행 중입니다. 완료된 뒤 같은 요청으로 다시 시도하세요.' }
    return { ok: false, error: '원본 검증 또는 생성 요청 저장에 실패했습니다. 파일과 설정을 확인하세요.' }
  } finally {
    if (source) try {
      if (!getDb().prepare('SELECT 1 FROM studio_jobs WHERE source_path=?').get(source.path)) await removeOwn(source.path)
    } catch { logWarn('studio', '원본 참조를 확인하지 못해 임시 원본을 보존했습니다.') }
  }
}

export async function retryJob(jobId: number): Promise<JobResult> {
  try {
    const result = getDb().transaction((): JobResult => {
      const key = `retry:${jobId}`
      const receipt = getDb().prepare('SELECT request_fingerprint FROM studio_requests WHERE request_key=?').get(key) as
        { request_fingerprint: string | null } | undefined
      if (receipt) return lookupRequest(key, receipt.request_fingerprint)!
      const parent = getJob(jobId)
      if (parent?.delete_started_at != null) return { ok: false, error: DELETE_PENDING }
      if (!parent || parent.status !== 'failed' || parent.run_token !== null) {
        return { ok: false, error: '실패한 생성만 다시 시도할 수 있습니다.' }
      }
      const id = createJob({ sourcePath: parent.source_path, sourceName: parent.source_name,
        sourceSha256: parent.source_sha256 ?? undefined, prompt: parent.prompt, model: parent.model,
        quality: parent.quality, count: parent.count, outDir: parent.out_dir, retryOf: parent.id,
        requestKey: key, requestFingerprint: parent.request_fingerprint ?? undefined })
      return { ok: true, jobId: id }
    }).immediate()
    if (result.ok) startJob(result.jobId)
    return result
  } catch {
    return { ok: false, error: '다시 시도할 생성 요청을 저장하지 못했습니다.' }
  }
}

export function startJob(jobId: number): void {
  void runJob(jobId).catch(() => { logWarn('studio', '생성 작업 상태를 저장하지 못했습니다.') })
}

function failJob(jobId: number, token: string, error: string): void {
  getDb().prepare(`UPDATE studio_jobs SET status='failed', error=?, finished_at=?, run_token=NULL
    WHERE id=? AND status='running' AND run_token=?`).run(error, nowIso(), jobId, token)
}

async function runJob(jobId: number): Promise<void> {
  const db = getDb()
  const token = randomUUID()
  const started = Date.now()
  if (db.prepare(`UPDATE studio_jobs SET status='running', started_at=?, run_token=?
    WHERE id=? AND status='queued' AND run_token IS NULL AND delete_started_at IS NULL`).run(nowIso(), token, jobId).changes !== 1) return
  const job = getJob(jobId)!
  const controller = new AbortController()
  owners.set(token, controller)
  let committed = false
  let staging: string | undefined
  let azureWork: Promise<unknown> | undefined
  const outputs: string[] = []
  const check = () => {
    controller.signal.throwIfAborted()
    if (Date.now() - started >= WORKFLOW_MS) throw new Error(INTERRUPTED)
    const current = getJob(jobId)
    if (!current || current.status !== 'running' || current.run_token !== token || current.delete_started_at !== null ||
        current.source_path !== job.source_path || current.source_sha256 !== job.source_sha256) {
      throw new Error(INTERRUPTED)
    }
  }
  let stop!: () => void
  const stopped = new Promise<void>((resolve) => {
    stop = () => {
      try { if (!committed) failJob(jobId, token, INTERRUPTED) }
      finally { resolve() }
    }
    controller.signal.addEventListener('abort', stop, { once: true })
  })
  const timer = setTimeout(() => controller.abort(), WORKFLOW_MS)
  const work = async () => {
    try {
      check()
      if (path.resolve(job.out_dir) !== path.resolve(STUDIO_DIR) && !inside(job.out_dir, STUDIO_DIR)) throw new Error('Invalid output folder')
      await fs.mkdir(job.out_dir, { recursive: true })
      check()
      const realDir = await fs.realpath(job.out_dir)
      check()
      if (realDir !== path.resolve(STUDIO_DIR) && !inside(realDir, STUDIO_DIR)) throw new Error('Invalid output link')
      const dir = path.join(job.out_dir, `.job-${jobId}-${token}`)
      await fs.mkdir(dir)
      staging = dir
      check()
      // Pin legacy internal jobs on first execution; new browser jobs already have a digest.
      const hash = job.source_sha256 ?? await fileDigest(job.source_path)
      check()
      await verifyFile(job.source_path, hash, check)
      check()
      await verifyImage(job.source_path)
      check()
      if (job.source_sha256 === null) {
        if (db.prepare('UPDATE studio_jobs SET source_sha256=? WHERE id=? AND run_token=? AND source_sha256 IS NULL')
          .run(hash, jobId, token).changes !== 1) throw new Error(INTERRUPTED)
        job.source_sha256 = hash
      }
      const input = path.join(dir, `source${path.extname(job.source_path)}`)
      const bytes = await fs.readFile(job.source_path)
      check()
      if (digest(bytes) !== hash) throw new Error('Source changed')
      await fs.writeFile(input, bytes, { flag: 'wx' })
      check()
      const prepped = await prepareForImageEdit(input, dir)
      check()
      if (!inside(prepped.path, dir)) throw new Error('Invalid prepared path')
      await verifyFile(job.source_path, hash, check)
      check()
      const result = await editImage({ imagePath: prepped.path, prompt: job.prompt, outDir: dir,
        n: job.count, quality: job.quality, model: job.model, outBasename: 'result', signal: controller.signal,
        onWorkSettled: (work) => { azureWork = work.catch(() => {}) } })
      check()
      if (result.paths.length !== job.count) throw new Error('Incomplete image response')
      const images: { path: string; sha256: string; bytes: number }[] = []
      for (const file of result.paths) {
        check()
        if (!inside(file, dir)) throw new Error('Invalid output path')
        const fitted = await prepareImage(file, dir)
        check()
        if (!inside(fitted.path, dir)) throw new Error('Invalid fitted path')
        const fittedHash = await fileDigest(fitted.path)
        check()
        await verifyFile(fitted.path, fittedHash, check, dir)
        const ext = await verifyImage(fitted.path, true)
        check()
        const bytes = await fs.readFile(fitted.path)
        check()
        const sha256 = digest(bytes)
        if (sha256 !== fittedHash) throw new Error('Normalized image changed during validation')
        const final = path.join(job.out_dir, `job-${jobId}-${randomUUID()}.${ext}`)
        await writeExclusive(final, bytes, () => { outputs.push(final) }, check)
        check()
        await verifyFile(final, sha256, check)
        images.push({ path: final, sha256, bytes: bytes.length })
      }
      for (const image of images) await verifyFile(image.path, image.sha256, check)
      await verifyFile(job.source_path, hash, check)
      check()
      db.transaction(() => {
        check()
        const done = db.prepare(`UPDATE studio_jobs SET status='done', finished_at=?, input_tokens=?, output_tokens=?,
          error=NULL, run_token=NULL WHERE id=? AND status='running' AND run_token=?`)
          .run(nowIso(), result.usage?.inputTokens ?? null, result.usage?.outputTokens ?? null, jobId, token)
        if (done.changes !== 1) throw new Error(INTERRUPTED)
        const insert = db.prepare('INSERT INTO studio_images (job_id, path, bytes, sha256, position, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        images.forEach((image, i) => insert.run(jobId, image.path, image.bytes, image.sha256, i, nowIso()))
      }).immediate()
      committed = true
    } catch (error) {
      // Late continuations never write DB state after losing their lease.
      if (!controller.signal.aborted) failJob(jobId, token, error instanceof ContentFilterError
        ? 'Azure 안전 필터에 막혔습니다. 프롬프트나 사진을 바꿔 주세요.'
        : Date.now() - started >= WORKFLOW_MS ? INTERRUPTED : '이미지 생성 또는 파일 검증에 실패했습니다. 파일과 설정을 확인하세요.')
    } finally {
      // SDK cancellation may precede real disk settlement. Never remove its directory early.
      if (azureWork) await azureWork
      if (!committed) for (const file of outputs) await removeOwn(file)
      if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {
        logWarn('studio', '생성 임시 폴더 정리에 실패했습니다.')
      })
    }
  }
  try { await Promise.race([work(), stopped]) }
  finally {
    clearTimeout(timer)
    owners.delete(token)
    controller.signal.removeEventListener('abort', stop)
  }
}

/** Recovery only invalidates leases. It never starts an old paid request. */
export function reapStaleJobs(): number {
  const db = getDb()
  const cutoff = new Date(Date.now() - WORKFLOW_MS).toISOString()
  let deletedLeases = 0
  const tokens = db.transaction(() => {
    const stale = db.prepare(`SELECT id, run_token FROM studio_jobs WHERE status IN ('queued','running')
      AND (julianday(COALESCE(started_at, created_at)) IS NULL OR
        julianday(COALESCE(started_at, created_at)) <= julianday(?))`)
      .all(cutoff) as { id: number; run_token: string | null }[]
    for (const job of stale) db.prepare(`UPDATE studio_jobs SET status='failed', error=?, finished_at=?, run_token=NULL
      WHERE id=? AND run_token IS ? AND status IN ('queued','running')`).run(INTERRUPTED, nowIso(), job.id, job.run_token)
    // Reclaim only the lease, never the intent: old unlinks may still be settling.
    deletedLeases = db.prepare(`UPDATE studio_jobs SET run_token=NULL, error=?,
      delete_started_at=COALESCE(delete_started_at, ?)
      WHERE status IN ('done','failed') AND run_token LIKE 'delete:%'
        AND (julianday(delete_started_at) IS NULL OR julianday(delete_started_at) <= julianday(?))`)
      .run(DELETE_PENDING, nowIso(), cutoff).changes
    return stale
  }).immediate()
  for (const job of tokens) if (job.run_token) owners.get(job.run_token)?.abort()
  return tokens.length + deletedLeases
}

export type DeleteJobResult = { ok: true; images: number; source: boolean } | { ok: false; error: string }
export async function deleteJob(jobId: number): Promise<DeleteJobResult> {
  const db = getDb()
  const token = `delete:${randomUUID()}`
  try {
    if (db.prepare(`UPDATE studio_jobs SET run_token=?, delete_started_at=?
      WHERE id=? AND status IN ('done','failed') AND run_token IS NULL
        AND NOT EXISTS (SELECT 1 FROM studio_jobs sibling
          WHERE sibling.source_path=studio_jobs.source_path AND sibling.id<>studio_jobs.id
            AND (sibling.run_token LIKE 'delete:%' OR (sibling.delete_started_at IS NOT NULL
              AND (sibling.run_token IS NOT NULL OR studio_jobs.delete_started_at IS NULL OR sibling.id<studio_jobs.id))))`)
      .run(token, nowIso(), jobId).changes !== 1) return { ok: false, error: '생성 또는 다른 작업 중이거나 이미 삭제된 생성입니다.' }
    const check = () => {
      const current = getJob(jobId)
      if (!current || current.run_token !== token || !['done', 'failed'].includes(current.status) ||
          current.delete_started_at === null) throw new Error('Deletion lease changed')
    }
    const job = getJob(jobId)!
    const images = listImages(jobId)
    const shared = db.prepare('SELECT 1 FROM studio_jobs WHERE source_path=? AND id<>?').get(job.source_path, jobId)
    const files = [...images.map((image) => image.path), ...(!shared ? [job.source_path] : [])]
    for (const file of files) {
      check()
      if (!inside(file, STUDIO_DIR)) throw new Error('Refusing to delete outside Studio')
      // ENOENT permits retry after a partially completed deletion; every other IO failure retains the row.
      try { await fs.unlink(file) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      check()
    }
    db.transaction(() => {
      check()
      db.prepare('UPDATE studio_requests SET deleted_at=? WHERE job_id=? AND deleted_at IS NULL').run(nowIso(), jobId)
      if (db.prepare('DELETE FROM studio_jobs WHERE id=? AND run_token=? AND status IN (\'done\',\'failed\')')
        .run(jobId, token).changes !== 1) throw new Error('Deletion lease changed')
    }).immediate()
    return { ok: true, images: images.length, source: !shared }
  } catch {
    return { ok: false, error: DELETE_PENDING }
  } finally {
    try { db.prepare('UPDATE studio_jobs SET run_token=NULL, error=? WHERE id=? AND run_token=?').run(DELETE_PENDING, jobId, token) }
    catch { logWarn('studio', '삭제 작업의 잠금을 해제하지 못했습니다.') }
  }
}

export type TransferResult = { ok: true; assetId: number; filename: string; alreadySent: boolean; archived: boolean }
  | { ok: false; error: string }

export async function sendToInbox(imageId: number): Promise<TransferResult> {
  const db = getDb()
  const owned: string[] = []
  let committed = false
  try {
    const importKey = `studio-image:${imageId}`
    const existing = (assetId: number | null = null): TransferResult | undefined => {
      const asset = db.prepare('SELECT id, filename, deleted_at FROM media_assets WHERE import_key=? OR id=?')
        .get(importKey, assetId) as { id: number; filename: string; deleted_at: string | null } | undefined
      return asset ? { ok: true, assetId: asset.id, filename: asset.filename, alreadySent: true, archived: asset.deleted_at !== null } : undefined
    }
    const sent = existing()
    if (sent) return sent
    const image = getImage(imageId)
    if (image?.sent_asset_id != null) {
      const linked = existing(image.sent_asset_id)
      if (linked) return linked
    }
    const job = image && getJob(image.job_id)
    if (job?.delete_started_at != null) return { ok: false, error: DELETE_PENDING }
    if (!image || !job || job.status !== 'done' || job.run_token !== null) {
      return { ok: false, error: '완료된 생성의 이미지만 보낼 수 있습니다. 다른 작업 중이면 잠시 기다려 주세요.' }
    }
    if (image.sent_asset_id !== null || !image.sha256 || !job.source_sha256) {
      return { ok: false, error: '이미지의 원본/변형 증명을 확인할 수 없습니다. 다시 생성해 주세요.' }
    }
    const check = () => {
      const current = getJob(job.id)
      const currentImage = getImage(imageId)
      if (!current || current.status !== 'done' || current.run_token !== null || current.delete_started_at !== null ||
          current.source_path !== job.source_path || current.source_sha256 !== job.source_sha256 ||
          !currentImage || currentImage.job_id !== image.job_id || currentImage.path !== image.path ||
          currentImage.sha256 !== image.sha256 || currentImage.bytes !== image.bytes) throw new Error('Studio changed during transfer')
    }
    await verifyFile(job.source_path, job.source_sha256, check)
    await verifyFile(image.path, image.sha256, check)
    const sourceExt = await verifyImage(job.source_path)
    check()
    const finalExt = await verifyImage(image.path, true)
    check()
    const sourceBytes = await fs.readFile(job.source_path)
    check()
    const finalBytes = await fs.readFile(image.path)
    check()
    if (digest(sourceBytes) !== job.source_sha256 || digest(finalBytes) !== image.sha256) throw new Error('Media changed')
    const sourcePath = path.join(UPLOAD_DIR, `${randomUUID()}.${sourceExt}`)
    const finalPath = path.join(GENERATED_DIR, `studio-${randomUUID()}.${finalExt}`)
    for (const [file, bytes] of [[sourcePath, sourceBytes], [finalPath, finalBytes]] as const) {
      await fs.mkdir(path.dirname(file), { recursive: true })
      check()
      await writeExclusive(file, bytes, () => { owned.push(file) }, check)
      check()
    }
    await verifyImage(sourcePath)
    check()
    await verifyImage(finalPath, true)
    check()
    await verifyFile(sourcePath, job.source_sha256, check, UPLOAD_DIR)
    await verifyFile(finalPath, image.sha256, check, GENERATED_DIR)
    await verifyFile(image.path, image.sha256, check)
    await verifyFile(job.source_path, job.source_sha256, check)
    const result = db.transaction((): TransferResult => {
      check()
      const winner = existing()
      if (winner) return winner
      if (getImage(imageId)?.sent_asset_id !== null) throw new Error('Transfer changed')
      const filename = path.basename(image.path)
      const assetId = Number(db.prepare(`INSERT INTO media_assets
        (filename, path, kind, bytes, status, source_sha256, import_key, screen_state, subject, created_at)
        VALUES (?, ?, 'image', ?, 'inbox', ?, ?, 'pending', NULL, ?)`)
        .run(filename, sourcePath, sourceBytes.length, job.source_sha256, importKey, nowIso()).lastInsertRowid)
      const variantId = Number(db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(assetId, job.source_sha256, image.sha256, finalPath, nowIso()).lastInsertRowid)
      db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variantId, assetId)
      if (db.prepare('UPDATE studio_images SET sent_asset_id=? WHERE id=? AND sent_asset_id IS NULL AND sha256=?')
        .run(assetId, imageId, image.sha256).changes !== 1) throw new Error('Transfer changed')
      return { ok: true, assetId, filename, alreadySent: false, archived: false }
    }).immediate()
    committed = result.ok && !result.alreadySent
    return result
  } catch {
    return { ok: false, error: '이미지 전송 또는 무결성 검증에 실패했습니다. 생성 상태와 파일을 확인하세요.' }
  } finally {
    if (!committed) for (const file of owned) try {
      // Never clean another transfer's registered copies, even on a losing request.
      if (!db.prepare('SELECT 1 FROM media_assets WHERE path=? UNION ALL SELECT 1 FROM media_variants WHERE path=?').get(file, file)) {
        await removeOwn(file)
      }
    } catch { logWarn('studio', '전송 파일의 참조를 확인하지 못해 복사본을 보존했습니다.') }
  }
}
