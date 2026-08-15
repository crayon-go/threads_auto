/**
 * 이미지 생성 스튜디오 — 업로드한 사진 + 프롬프트로 1~8장을 만든다.
 *
 * **왜 백그라운드 잡인가 (실측 근거)**
 *   같은 엔드포인트를 실제로 재 본 결과:
 *     quality=high, n=2  → 125초, 출력 14,048토큰 ≈ $0.42 (1장 $0.21)
 *     quality=low,  n=8  →  43초, 1장 ~$0.006
 *   즉 `n` 은 **한 번의 API 호출**로 처리되고 시간이 장수에 비례하지 않는다. 그래도
 *   high 8장은 8분을 넘길 수 있어 Server Action(응답이 열려 있는 경로) 안에서 끝낼 수 없다.
 *   그래서 액션은 잡 행만 만들고 즉시 돌아오고, 실제 호출은 여기서 응답 밖에서 돈다.
 *   화면은 `getJob()` 을 폴링해 진행 상황을 본다 — 페이지를 떠나도 잡은 계속 돈다.
 *
 * 결과는 `media/studio/<폴더>/` 에 저장한다. 브라우저는 임의의 OS 경로에 파일을 쓸 수
 * 없으므로 "다운로드 경로" 는 이 폴더 이름이고, 고른 것만 브라우저로 내려받는다.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import {
  AzureImageError,
  ContentFilterError,
  editImage,
  listImageModels,
  type ImageModel,
  type ImageQuality,
} from '@/lib/clients/azure-image'
import { signMediaPath } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { prepareForImageEdit } from '@/lib/media/image-prep'
import { STUDIO_SRC_DIR, ensureMediaDirs, relativeToProject, safeFilename, uniquePath } from '@/lib/media/paths'
import { SQL_NOW, nowIso } from '@/lib/time'

export const MIN_COUNT = 1
export const MAX_COUNT = 8

/** 이미지 출력 토큰 단가 ($30 / 1M). 실비용 표시에 쓴다. */
const OUTPUT_TOKEN_USD = 30 / 1_000_000

export type StudioJobStatus = 'queued' | 'running' | 'done' | 'failed'

export type StudioJobRow = {
  id: number
  status: StudioJobStatus
  source_path: string
  source_name: string
  prompt: string
  model: string
  quality: ImageQuality
  count: number
  out_dir: string
  error: string | null
  input_tokens: number | null
  output_tokens: number | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export type StudioImageRow = {
  id: number
  job_id: number
  path: string
  bytes: number | null
  position: number
  sent_asset_id: number | null
  created_at: string
}

/* ── 모델 목록 ────────────────────────────────────────────── */

/**
 * 쓸 수 있는 이미지 모델. Azure 에 물어보고, 실패하면 .env 의 배포명 하나로 폴백한다.
 * 하드코딩하지 않는 이유는 배포명이 리소스마다 다르고 새 모델이 계속 추가되기 때문이다.
 */
export async function availableModels(): Promise<{ models: ImageModel[]; error: string | null }> {
  try {
    const models = await listImageModels()
    if (models.length > 0) return { models, error: null }
    return { models: [], error: '이 Azure 리소스에 배포된 이미지 모델이 없습니다.' }
  } catch (e) {
    const fallback = process.env.AZURE_OPENAI_DEPLOYMENT
    const reason = e instanceof Error ? e.message : String(e)
    logWarn('studio', '모델 목록 조회 실패 — .env 배포명으로 폴백합니다', { error: reason })
    return {
      models: fallback ? [{ deployment: fallback, model: fallback }] : [],
      error: `모델 목록을 가져오지 못했습니다 (${reason})`,
    }
  }
}

/* ── 조회 ─────────────────────────────────────────────────── */

export function getJob(id: number): StudioJobRow | undefined {
  return getDb().prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id) as
    | StudioJobRow
    | undefined
}

export function listJobs(limit = 20): StudioJobRow[] {
  return getDb()
    .prepare('SELECT * FROM studio_jobs ORDER BY id DESC LIMIT ?')
    .all(limit) as StudioJobRow[]
}

export function listImages(jobId: number): StudioImageRow[] {
  return getDb()
    .prepare('SELECT * FROM studio_images WHERE job_id = ? ORDER BY position')
    .all(jobId) as StudioImageRow[]
}

export function getImage(id: number): StudioImageRow | undefined {
  return getDb().prepare('SELECT * FROM studio_images WHERE id = ?').get(id) as
    | StudioImageRow
    | undefined
}

/** 실비용 (출력 토큰 × $30/1M). 토큰이 없으면 null. */
export function jobCostUsd(job: StudioJobRow): number | null {
  return job.output_tokens ? job.output_tokens * OUTPUT_TOKEN_USD : null
}

/* ── 다운로드 서명 ────────────────────────────────────────── */

/** 다운로드 링크 유효 시간. 화면을 열어 둔 채 오래 두어도 되게 12시간. */
export const DOWNLOAD_TTL_SEC = 12 * 60 * 60

/**
 * 다운로드 서명 대상.
 *
 * **잡 번호**에만 서명하는 이유: 선택은 화면에서 계속 바뀌지만 언제나 한 잡 안에 있다.
 * 잡 하나에 한 번 서명해 두면 어떤 조합을 골라도 그 서명으로 검증되고, 라우트는
 * "서명된 잡에 속한 이미지" 로 대상을 한정하므로 다른 잡은 새어 나가지 않는다.
 */
export function studioDownloadMessage(jobId: number): string {
  return `studio-job:${jobId}`
}

/** 페이지가 잡마다 하나씩 만들어 클라이언트에 넘기는 서명. */
export function studioDownloadToken(jobId: number): { expires: number; token: string } {
  const expires = Math.floor(Date.now() / 1000) + DOWNLOAD_TTL_SEC
  return { expires, token: signMediaPath(studioDownloadMessage(jobId), expires) }
}

/* ── 업로드 ───────────────────────────────────────────────── */

/** 업로드한 원본을 studio/_source 에 저장한다. 결과 폴더와 섞지 않는다. */
export async function saveSource(
  originalName: string,
  bytes: Buffer,
): Promise<{ path: string; name: string }> {
  await ensureMediaDirs()
  const dest = await uniquePath(STUDIO_SRC_DIR, safeFilename(originalName))
  await fs.writeFile(dest, bytes)
  return { path: dest, name: path.basename(dest) }
}

/* ── 잡 생성 · 실행 ───────────────────────────────────────── */

export type CreateJobInput = {
  sourcePath: string
  sourceName: string
  prompt: string
  model: string
  quality: ImageQuality
  count: number
  outDir: string
}

/** 잡 행을 만든다 (아직 실행하지 않는다). */
export function createJob(input: CreateJobInput): number {
  const res = getDb()
    .prepare(
      `INSERT INTO studio_jobs (status, source_path, source_name, prompt, model, quality, count, out_dir, created_at)
       VALUES ('queued', @sourcePath, @sourceName, @prompt, @model, @quality, @count, @outDir, ${SQL_NOW})`,
    )
    .run({
      ...input,
      count: Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.trunc(input.count))),
    })
  return Number(res.lastInsertRowid)
}

/**
 * 잡을 응답 밖에서 실행한다.
 *
 * `void` 로 띄우고 기다리지 않는다 — Server Action 이 8분을 붙잡고 있으면 안 된다.
 * 프로세스가 죽으면 잡은 running 으로 남는데, 그 판정은 `reapStaleJobs()` 가 한다.
 */
export function startJob(jobId: number): void {
  void runJob(jobId).catch((e) => {
    logError('studio', `잡 #${jobId} 실행 중 예외`, { error: e })
    failJob(jobId, e instanceof Error ? e.message : String(e))
  })
}

async function runJob(jobId: number): Promise<void> {
  const db = getDb()
  // queued 인 잡만 집는다 — 폴링이 겹쳐 두 번 실행되지 않게 원자적으로 전이시킨다
  const claimed = db
    .prepare(
      `UPDATE studio_jobs SET status='running', started_at=${SQL_NOW}
        WHERE id=? AND status='queued'`,
    )
    .run(jobId)
  if (claimed.changes !== 1) return

  const job = getJob(jobId)
  if (!job) return

  logInfo('studio', `이미지 생성 시작 #${jobId} — ${job.count}장 (${job.model}, ${job.quality})`, {
    source: job.source_name,
  })

  let preppedPath: string | null = null
  let preppedCreated = false
  try {
    await fs.mkdir(job.out_dir, { recursive: true })
    // 입력을 먼저 줄인다 — 큰 원본은 시간과 비용만 늘린다 (WEBP 불가·25MB 제한도 여기서 흡수)
    const prepped = await prepareForImageEdit(job.source_path, job.out_dir)
    preppedPath = prepped.path
    preppedCreated = prepped.created

    const base = path.basename(job.source_name, path.extname(job.source_name))
    const result = await editImage({
      imagePath: prepped.path,
      prompt: job.prompt,
      outDir: job.out_dir,
      n: job.count,
      quality: job.quality,
      model: job.model,
      // 같은 원본으로 여러 번 돌리면 파일명이 겹치므로 잡 번호를 섞는다
      outBasename: `${base}-${jobId}`,
    })

    const insert = db.prepare(
      `INSERT INTO studio_images (job_id, path, bytes, position, created_at)
       VALUES (?, ?, ?, ?, ${SQL_NOW})`,
    )
    for (const [i, p] of result.paths.entries()) {
      const stat = await fs.stat(p).catch(() => null)
      insert.run(jobId, p, stat?.size ?? null, i)
    }

    db.prepare(
      `UPDATE studio_jobs SET status='done', finished_at=?, input_tokens=?, output_tokens=?, error=NULL
        WHERE id=?`,
    ).run(nowIso(), result.usage?.inputTokens ?? null, result.usage?.outputTokens ?? null, jobId)

    logInfo('studio', `이미지 생성 완료 #${jobId} — ${result.paths.length}장`, {
      outputTokens: result.usage?.outputTokens,
      dir: relativeToProject(job.out_dir),
    })
  } catch (e) {
    // 안전 필터는 다시 눌러도 같은 결과다 → 사람이 프롬프트를 고쳐야 한다는 것을 알린다
    const reason =
      e instanceof ContentFilterError
        ? `Azure 안전 필터에 막혔습니다. 프롬프트나 사진을 바꿔 주세요. (${e.message})`
        : e instanceof AzureImageError
          ? `${e.message} (HTTP ${e.status})`
          : e instanceof Error
            ? e.message
            : String(e)
    failJob(jobId, reason)
    logWarn('studio', `이미지 생성 실패 #${jobId}`, { reason })
  } finally {
    // 임시 축소본은 지운다 (업로드 원본은 남긴다 — 다시 돌릴 수 있게)
    if (preppedPath && preppedCreated && preppedPath !== job.source_path) {
      await fs.unlink(preppedPath).catch(() => {})
    }
  }
}

function failJob(jobId: number, error: string): void {
  getDb()
    .prepare(
      `UPDATE studio_jobs SET status='failed', error=?, finished_at=${SQL_NOW}
        WHERE id=? AND status IN ('queued','running')`,
    )
    .run(error.slice(0, 500), jobId)
}

/**
 * 서버가 재시작되면 running 잡은 되살아나지 않는다 (실행은 메모리 안에 있었으므로).
 * 화면이 영원히 "생성 중" 을 보여 주지 않게, 오래 멈춰 있는 잡을 실패로 정리한다.
 *
 * 20분 기준: 최악(high, 8장)이 8~10분이므로 두 배 정도 여유를 둔다.
 */
export function reapStaleJobs(): number {
  const cutoff = new Date(Date.now() - 20 * 60 * 1000).toISOString()
  const res = getDb()
    .prepare(
      `UPDATE studio_jobs
          SET status='failed',
              error='서버가 재시작되어 진행 상황을 잃었습니다. 다시 생성해 주세요.',
              finished_at=${SQL_NOW}
        WHERE status IN ('queued','running')
          AND COALESCE(started_at, created_at) < ?`,
    )
    .run(cutoff)
  return res.changes
}

/* ── inbox 로 보내기 ──────────────────────────────────────── */

/**
 * 생성 결과를 media/inbox 로 **복사**하고 대장에 등록해 게시 대상으로 만든다.
 *
 * 왜 이동이 아니라 복사인가: studio 갤러리에서 결과가 사라지면 "어떤 걸 보냈는지" 를
 * 다시 볼 수 없다. inbox 쪽은 게시 후 used 로 옮겨지므로 두 경로가 서로 간섭하지 않는다.
 */
export async function sendToInbox(
  imageId: number,
): Promise<{ ok: true; filename: string } | { ok: false; error: string }> {
  const image = getImage(imageId)
  if (!image) return { ok: false, error: '이미지를 찾을 수 없습니다.' }
  if (image.sent_asset_id) {
    const existing = getDb()
      .prepare('SELECT filename FROM media_assets WHERE id = ?')
      .get(image.sent_asset_id) as { filename: string } | undefined
    // 대장에서 지웠으면 다시 보낼 수 있어야 한다
    if (existing) return { ok: false, error: `이미 미디어로 보냈습니다 (${existing.filename}).` }
  }

  const bytes = await fs.readFile(image.path).catch(() => null)
  if (!bytes) return { ok: false, error: '파일이 사라졌습니다. 다시 생성해 주세요.' }

  // saveUpload 가 크기·종횡비 검사와 대장 등록을 함께 해 준다 — 규칙을 두 벌 두지 않는다
  const { saveUpload } = await import('@/lib/services/media-manager')
  const r = await saveUpload(path.basename(image.path), bytes)
  if (!r.ok) return { ok: false, error: r.error }

  getDb().prepare('UPDATE studio_images SET sent_asset_id=? WHERE id=?').run(r.asset.id, imageId)
  logInfo('studio', `생성 이미지를 미디어로 보냈습니다: ${r.asset.filename}`)
  return { ok: true, filename: r.asset.filename }
}
