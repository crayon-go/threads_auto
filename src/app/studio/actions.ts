'use server'

import path from 'node:path'
import { revalidatePath } from 'next/cache'
import type { ImageQuality } from '@/lib/clients/azure-image'
import { mediaPreviewUrl } from '@/lib/clients/media-host'
import { relativeToProject, studioFolderPath } from '@/lib/media/paths'
import { isUploadKey, validateBrowserUploads } from '@/lib/media/upload-rules'
import { sanitizeText } from '@/lib/redact'
import {
  MAX_COUNT, MIN_COUNT, deleteJob, getJob, listImages, reapStaleJobs, retryJob,
  sendToInbox, studioDownloadToken, submitGeneration, type StudioJobStatus,
} from '@/lib/services/studio'

export type ActionResult = { ok: boolean; message: string; sentIds?: number[]; failedIds?: number[] }
export type StartResult = ActionResult & { jobId?: number }

export async function startGeneration(_prev: StartResult | null, formData: FormData): Promise<StartResult> {
  try {
    const requestId = formData.get('request_id')
    if (!isUploadKey(requestId)) return { ok: false, message: '유효한 요청 ID(UUID)가 필요합니다. 새 요청으로 다시 시도하세요.' }
    const files = formData.getAll('image')
    const file = files[0]
    if (files.length !== 1 || !(file instanceof File)) return { ok: false, message: '원본 이미지 한 장을 선택하세요.' }
    // This gate must run before arrayBuffer, decoding, or any filesystem operation.
    const invalid = validateBrowserUploads([file], { imagesOnly: true })
    if (invalid) return { ok: false, message: invalid }
    const prompt = String(formData.get('prompt') ?? '').trim()
    if (!prompt || prompt.length > 32_000) return { ok: false, message: '프롬프트를 1~32,000자로 입력하세요.' }
    const model = String(formData.get('model') ?? '').trim()
    if (!model || model.length > 256) return { ok: false, message: '유효한 모델 배포명을 선택하세요.' }
    const quality = String(formData.get('quality') ?? 'high')
    if (!['low', 'medium', 'high'].includes(quality)) return { ok: false, message: '유효한 품질을 선택하세요.' }
    const count = Number(formData.get('count') ?? '1')
    if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
      return { ok: false, message: `장수는 ${MIN_COUNT}~${MAX_COUNT} 중에서 고르세요.` }
    }
    const result = await submitGeneration({ requestKey: requestId, sourceName: file.name,
      bytes: Buffer.from(await file.arrayBuffer()), prompt, model, quality: quality as ImageQuality, count,
      outDir: studioFolderPath(String(formData.get('folder') ?? '')) })
    if (!result.ok) return { ok: false, message: result.error }
    revalidatePath('/studio')
    return { ok: true, jobId: result.jobId, message: '생성 요청을 접수했습니다. 같은 요청은 중복 실행하지 않습니다.' }
  } catch {
    return { ok: false, message: '생성 요청을 처리하지 못했습니다. 같은 요청 ID로 다시 확인해 주세요.' }
  }
}

export async function retryGeneration(jobId: number): Promise<StartResult> {
  if (!Number.isSafeInteger(jobId) || jobId <= 0) return { ok: false, message: '유효한 생성 번호가 필요합니다.' }
  try {
    const result = await retryJob(jobId)
    if (!result.ok) return { ok: false, message: result.error }
    revalidatePath('/studio')
    return { ok: true, jobId: result.jobId, message: '재시도 요청을 접수했습니다. 이전 생성 기록은 유지됩니다.' }
  } catch {
    return { ok: false, message: '재시도 요청을 처리하지 못했습니다. 다시 확인해 주세요.' }
  }
}

export type JobSnapshot = {
  id: number; status: StudioJobStatus; count: number; error: string | null; outputTokens: number | null
  outDir: string; model: string; quality: ImageQuality; prompt: string
  createdAt: string; startedAt: string | null; finishedAt: string | null
  retryOf: number | null; canRetry: boolean
  source: { name: string; previewUrl: string | null; fullUrl: string | null }
  images: { id: number; filename: string; previewUrl: string | null; fullUrl: string | null; sent: boolean }[]
  download: { expires: number; token: string }
}

/** Missing rows are null; operational failures throw a safe, distinguishable error. */
export async function pollJob(jobId: number): Promise<JobSnapshot | null> {
  try {
    if (!Number.isSafeInteger(jobId) || jobId <= 0) return null
    reapStaleJobs()
    const job = getJob(jobId)
    if (!job) return null
    const images = listImages(jobId).map((image) => ({
      id: image.id, filename: path.basename(image.path),
      previewUrl: mediaPreviewUrl(image.path, 720, image.sha256 ?? undefined),
      fullUrl: mediaPreviewUrl(image.path, undefined, image.sha256 ?? undefined),
      sent: image.sent_asset_id !== null,
    }))
    return {
      id: job.id, status: job.status, count: job.count, error: job.error ? sanitizeText(job.error) : null,
      outputTokens: job.output_tokens, outDir: relativeToProject(job.out_dir), model: job.model,
      quality: job.quality, prompt: job.prompt, createdAt: job.created_at, startedAt: job.started_at,
      finishedAt: job.finished_at, retryOf: job.retry_of,
      canRetry: job.status === 'failed' && job.run_token === null && job.delete_started_at === null,
      source: { name: job.source_name, previewUrl: mediaPreviewUrl(job.source_path, 720, job.source_sha256 ?? undefined),
        fullUrl: mediaPreviewUrl(job.source_path, undefined, job.source_sha256 ?? undefined) },
      images, download: studioDownloadToken(job.id),
    }
  } catch {
    throw Object.assign(new Error('생성 상태를 조회하지 못했습니다. 잠시 후 다시 확인하세요.'), { code: 'STUDIO_POLL_FAILED' })
  }
}

export async function pollJobs(jobIds: number[]): Promise<JobSnapshot[]> {
  if (!Array.isArray(jobIds) || jobIds.length > 20 || jobIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw Object.assign(new Error('생성 상태는 유효한 번호로 한 번에 20개까지 조회할 수 있습니다.'), { code: 'STUDIO_POLL_INVALID_IDS' })
  }
  const snapshots = await Promise.all([...new Set(jobIds)].map(pollJob))
  return snapshots.filter((snapshot): snapshot is JobSnapshot => snapshot !== null)
}

export async function deleteJobAction(jobId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(jobId) || jobId <= 0) return { ok: false, message: '유효한 생성 번호가 필요합니다.' }
  try {
    const result = await deleteJob(jobId)
    revalidatePath('/studio')
    return result.ok ? { ok: true, message: `생성 #${jobId}을 지웠습니다. 전송한 미디어와 게시 기록은 유지됩니다.` }
      : { ok: false, message: result.error }
  } catch {
    return { ok: false, message: '생성을 삭제하지 못했습니다. 상태를 확인하고 다시 시도하세요.' }
  }
}

export async function sendSelectedToInbox(imageIds: number[]): Promise<ActionResult> {
  if (!Array.isArray(imageIds) || imageIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    return { ok: false, message: '유효한 이미지 번호를 선택하세요.' }
  }
  const ids = [...new Set(imageIds)]
  if (!ids.length || ids.length > MAX_COUNT) return { ok: false, message: '전송할 이미지를 1~8개 선택하세요.' }
  const sentIds: number[] = []
  const failedIds: number[] = []
  for (const id of ids) {
    try {
      const result = await sendToInbox(id)
      if (result.ok) sentIds.push(id)
      else failedIds.push(id)
    } catch { failedIds.push(id) }
  }
  try { revalidatePath('/studio'); revalidatePath('/media') } catch { /* Results are already committed. */ }
  return { ok: failedIds.length === 0, sentIds, failedIds,
    message: failedIds.length
      ? `${sentIds.length}개 전송 확인, ${failedIds.length}개 실패했습니다. 실패한 항목만 다시 시도하세요.`
      : `${sentIds.length}개 전송을 확인했습니다 (이미 전송한 항목 포함). 미디어에서 인물 분류와 사진 검사를 완료하세요.` }
}
