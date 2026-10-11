import path from 'node:path'
import type { ImageQuality } from '@/lib/clients/azure-image'
import { mediaPreviewUrl } from '@/lib/clients/media-host'
import { relativeToProject } from '@/lib/media/paths'
import { sanitizeText } from '@/lib/redact'
import { getJob, listImages, reapStaleJobs, studioDownloadToken, type StudioJobStatus } from './studio'

export type JobSnapshot = {
  id: number; status: StudioJobStatus; count: number; error: string | null; outputTokens: number | null
  outDir: string; model: string; quality: ImageQuality; prompt: string
  createdAt: string; startedAt: string | null; finishedAt: string | null
  retryOf: number | null; canRetry: boolean
  source: { name: string; previewUrl: string | null; fullUrl: string | null }
  images: { id: number; filename: string; previewUrl: string | null; fullUrl: string | null; sent: boolean }[]
  download: { expires: number; token: string }
}

/** A batch performs stale-job recovery once, retaining the original polling behavior. */
export function studioSnapshots(jobIds: number[]): JobSnapshot[] {
  if (!Array.isArray(jobIds) || jobIds.length > 20 || jobIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw Object.assign(new Error('생성 상태는 유효한 번호로 한 번에 20개까지 조회할 수 있습니다.'), { code: 'STUDIO_POLL_INVALID_IDS' })
  }
  try {
    reapStaleJobs()
    return [...new Set(jobIds)].flatMap((id) => {
      const job = getJob(id)
      if (!job) return []
      const images = listImages(id).map((image) => ({
        id: image.id, filename: path.basename(image.path),
        previewUrl: mediaPreviewUrl(image.path, 720, image.sha256 ?? undefined),
        fullUrl: mediaPreviewUrl(image.path, undefined, image.sha256 ?? undefined),
        sent: image.sent_asset_id !== null,
      }))
      return [{
        id: job.id, status: job.status, count: job.count, error: job.error ? sanitizeText(job.error) : null,
        outputTokens: job.output_tokens, outDir: relativeToProject(job.out_dir), model: job.model,
        quality: job.quality, prompt: job.prompt, createdAt: job.created_at, startedAt: job.started_at,
        finishedAt: job.finished_at, retryOf: job.retry_of,
        canRetry: job.status === 'failed' && job.run_token === null && job.delete_started_at === null,
        source: { name: job.source_name, previewUrl: mediaPreviewUrl(job.source_path, 720, job.source_sha256 ?? undefined),
          fullUrl: mediaPreviewUrl(job.source_path, undefined, job.source_sha256 ?? undefined) },
        images, download: studioDownloadToken(job.id),
      }]
    })
  } catch {
    throw Object.assign(new Error('생성 상태를 조회하지 못했습니다. 잠시 후 다시 확인하세요.'), { code: 'STUDIO_POLL_FAILED' })
  }
}
