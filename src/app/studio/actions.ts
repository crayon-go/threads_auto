'use server'

import { revalidatePath } from 'next/cache'
import { isAzureImageConfigured, type ImageQuality } from '@/lib/clients/azure-image'
import { studioFolderPath } from '@/lib/media/paths'
import { detectKind, validateSize } from '@/lib/media/spec'
import {
  MAX_COUNT,
  MIN_COUNT,
  getJob,
  listImages,
  studioDownloadToken,
  type StudioJobStatus,
} from '@/lib/services/studio'

export type ActionResult = { ok: boolean; message: string }

/** 폼 제출 결과 — 성공하면 화면이 이 jobId 를 폴링한다. */
export type StartResult = ActionResult & { jobId?: number }

const QUALITIES: ImageQuality[] = ['low', 'medium', 'high']

/**
 * 생성 요청. **잡을 만들고 바로 돌아온다.**
 *
 * 여기서 기다리지 않는 이유: 고품질 8장은 8분을 넘길 수 있어 Server Action 응답이
 * 그때까지 열려 있으면 안 된다. 실제 호출은 응답 밖에서 돌고, 화면은 폴링한다.
 */
export async function startGeneration(
  _prev: StartResult | null,
  formData: FormData,
): Promise<StartResult> {
  if (!isAzureImageConfigured()) {
    return { ok: false, message: 'Azure OpenAI 설정이 비어 있습니다. .env.local 을 확인하세요.' }
  }

  const file = formData.get('image')
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, message: '원본 이미지를 선택하세요.' }
  }
  const kind = detectKind(file.name)
  if (kind !== 'image') {
    return { ok: false, message: 'JPG 또는 PNG 이미지만 올릴 수 있습니다. (WEBP·비디오 불가)' }
  }
  const tooBig = validateSize('image', file.size)
  if (tooBig) return { ok: false, message: tooBig }

  const prompt = String(formData.get('prompt') ?? '').trim()
  if (!prompt) return { ok: false, message: '프롬프트를 입력하세요.' }
  if (prompt.length > 32_000) {
    return { ok: false, message: '프롬프트가 너무 깁니다 (32,000자 이하).' }
  }

  const model = String(formData.get('model') ?? '').trim()
  if (!model) return { ok: false, message: '모델을 선택하세요.' }

  const rawQuality = String(formData.get('quality') ?? 'high')
  const quality = (QUALITIES as string[]).includes(rawQuality)
    ? (rawQuality as ImageQuality)
    : 'high'

  const count = Number(formData.get('count') ?? '1')
  if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
    return { ok: false, message: `장수는 ${MIN_COUNT}~${MAX_COUNT} 중에서 고르세요.` }
  }

  const outDir = studioFolderPath(String(formData.get('folder') ?? ''))

  const { createJob, saveSource, startJob } = await import('@/lib/services/studio')
  const bytes = Buffer.from(await file.arrayBuffer())
  const source = await saveSource(file.name, bytes)

  const jobId = createJob({
    sourcePath: source.path,
    sourceName: source.name,
    prompt,
    model,
    quality,
    count,
    outDir,
  })
  startJob(jobId)

  revalidatePath('/studio')
  return {
    ok: true,
    jobId,
    message: `생성을 시작했습니다 (${count}장). 이 페이지를 떠나도 계속 진행됩니다.`,
  }
}

/** 화면 폴링용 — 잡 상태와 결과 목록을 한 번에 준다. */
export type JobSnapshot = {
  id: number
  status: StudioJobStatus
  count: number
  error: string | null
  outputTokens: number | null
  /** 저장 폴더 (media/studio/...) */
  outDir: string
  /**
   * 업로드한 원본. 결과와 나란히 보여 주려고 함께 넘긴다 —
   * "다른 사람이 찍은 듯하게" 가 목적이라 원본 없이 결과만 보면 판단할 수가 없다.
   */
  source: { name: string; previewUrl: string | null }
  images: { id: number; filename: string; previewUrl: string | null; sent: boolean }[]
  /** 다운로드 링크에 붙일 서명 */
  download: { expires: number; token: string }
}

export async function pollJob(jobId: number): Promise<JobSnapshot | null> {
  const job = getJob(jobId)
  if (!job) return null

  const { mediaPreviewUrl } = await import('@/lib/clients/media-host')
  const path = await import('node:path')
  const images = listImages(jobId).map((img) => ({
    id: img.id,
    filename: path.basename(img.path),
    previewUrl: mediaPreviewUrl(img.path, 720),
    sent: img.sent_asset_id !== null,
  }))

  const { relativeToProject } = await import('@/lib/media/paths')
  return {
    id: job.id,
    status: job.status,
    count: job.count,
    error: job.error,
    outputTokens: job.output_tokens,
    outDir: relativeToProject(job.out_dir),
    source: { name: job.source_name, previewUrl: mediaPreviewUrl(job.source_path, 720) },
    images,
    download: studioDownloadToken(job.id),
  }
}

/**
 * 지난 생성 하나를 지운다 — 목록 행과 파일을 함께 없앤다.
 *
 * 화면에서 두 번 눌러야 실행된다('삭제' → '정말 삭제'). 되돌릴 수 없으므로
 * 미리보기를 보고 있는 상태에서 한 번의 오클릭으로 지워지면 안 된다.
 */
export async function deleteJobAction(jobId: number): Promise<ActionResult> {
  const { deleteJob } = await import('@/lib/services/studio')
  const r = await deleteJob(jobId)
  revalidatePath('/studio')
  if (!r.ok) return { ok: false, message: r.error }

  const source = r.source ? ' 업로드 원본도 지웠습니다.' : ''
  return { ok: true, message: `생성 #${jobId} 을(를) 지웠습니다 (이미지 ${r.images}장).${source}` }
}

/** 고른 결과를 media/inbox 로 보내 게시할 수 있게 만든다. */
export async function sendSelectedToInbox(imageIds: number[]): Promise<ActionResult> {
  if (imageIds.length === 0) return { ok: false, message: '보낼 이미지를 선택하세요.' }

  const { sendToInbox } = await import('@/lib/services/studio')
  let sent = 0
  const errors: string[] = []
  for (const id of imageIds) {
    const r = await sendToInbox(id)
    if (r.ok) sent++
    else errors.push(r.error)
  }

  revalidatePath('/studio')
  revalidatePath('/media')
  if (sent === 0) return { ok: false, message: errors[0] ?? '보내지 못했습니다.' }
  const suffix = errors.length ? ` (${errors.length}개 실패: ${errors[0]})` : ''
  return {
    ok: true,
    message: `${sent}개를 미디어로 보냈습니다. 승인 큐의 사진 글에 쓰입니다.${suffix}`,
  }
}
