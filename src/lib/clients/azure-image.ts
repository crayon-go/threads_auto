/**
 * Azure OpenAI gpt-image-2 이미지 편집 클라이언트.
 *
 * 설계 근거 (공식 문서 확인 사항)
 * - **v1 preview 경로**를 쓴다: `POST {endpoint}/openai/v1/images/edits?api-version=preview`.
 *   구식 `deployments/{d}/images/edits` 경로는 size 가 고정 enum(1024x1024 등)이라
 *   gpt-image-2 의 임의 해상도를 못 쓴다. 배포명은 body 의 `model` 로 넘긴다.
 * - **`input_fidelity: "high"` 가 핵심**이다. 문서: "faces are preserved more accurately
 *   than in standard mode". 사용자 본인 사진의 얼굴이 바뀌면 안 되므로 항상 high 로 보낸다.
 * - multipart/form-data 지만 **Content-Type 헤더를 직접 세팅하지 않는다** — FormData 가
 *   boundary 를 만들어야 한다. 헤더는 api-key 만 넣는다.
 * - 응답은 항상 base64(`data[0].b64_json`). gpt-image 계열은 URL 을 주지 않는다.
 * - 콘텐츠 필터 에러는 chat 과 형태가 다르다: `{"error":{"code":"contentFilter",...}}` (camelCase).
 *   이 경우 호출자가 **원본 사진으로 폴백**해야 한다 (사진을 낭비하지 않도록).
 * - 기본 쿼터가 5 images/min 이라 429 는 정상적으로 발생한다 → 백오프 재시도.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { optionalEnv, requireEnv } from '@/lib/env'

/** 변형이 안전 필터에 막힌 경우. 호출자는 원본으로 폴백해야 한다. */
export class ContentFilterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContentFilterError'
  }
}

export class AzureImageError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'AzureImageError'
  }

  /** 쿼터(5 images/min) 또는 일시적 서버 오류 — 재시도할 만하다. */
  get retryable(): boolean {
    return this.status === 429 || this.status === 0 || this.status >= 500
  }
}

export function isAzureImageConfigured(): boolean {
  return Boolean(process.env.AZURE_OPENAI_API_KEY && process.env.AZURE_OPENAI_ENDPOINT)
}

/** 배포명. .env 의 AZURE_OPENAI_DEPLOYMENT 또는 _DEPLOYMENT_2 를 받아들인다. */
function deploymentName(): string {
  return (
    optionalEnv('AZURE_OPENAI_DEPLOYMENT') ??
    optionalEnv('AZURE_OPENAI_DEPLOYMENT_2') ??
    'gpt-image-2'
  )
}

function editsUrl(): string {
  const endpoint = requireEnv('AZURE_OPENAI_ENDPOINT').replace(/\/+$/, '')
  // api-version 은 v1 경로에서 'preview' 고정이다. 예전 날짜 버전이 들어와도 무시한다.
  return `${endpoint}/openai/v1/images/edits?api-version=preview`
}

type EditResponse = {
  data?: { b64_json?: string }[]
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }
  error?: { code?: string; message?: string }
}

export type EditImageResult = {
  /** 저장된 결과 파일 경로 */
  path: string
  usage?: { inputTokens?: number; outputTokens?: number }
}

export type EditImageOptions = {
  /** 원본 이미지 경로 (PNG/JPG, WEBP 불가) */
  imagePath: string
  prompt: string
  /** 결과를 저장할 디렉토리 */
  outDir: string
  /** '1024x1024' 형태. 생략하면 모델이 정한다. */
  size?: string
  /** 최대 재시도 횟수 (429 대비) */
  maxAttempts?: number
}

/**
 * 이미지를 편집한다.
 *
 * @throws ContentFilterError 안전 필터에 막힌 경우 (호출자가 원본으로 폴백)
 * @throws AzureImageError 그 외 API 오류
 */
export async function editImage(opts: EditImageOptions): Promise<EditImageResult> {
  const maxAttempts = opts.maxAttempts ?? 3
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await editImageOnce(opts)
    } catch (e) {
      lastError = e
      // 필터 차단은 재시도해도 같은 결과다
      if (e instanceof ContentFilterError) throw e
      if (e instanceof AzureImageError && !e.retryable) throw e
      if (attempt < maxAttempts) {
        // 쿼터가 분당 5장이라 넉넉히 기다린다
        const waitMs = 15_000 * attempt
        logWarn('azure-image', `변형 실패 — ${waitMs / 1000}초 후 재시도 (${attempt}/${maxAttempts})`, {
          error: e instanceof Error ? e.message : String(e),
        })
        await new Promise((r) => setTimeout(r, waitMs))
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function editImageOnce(opts: EditImageOptions): Promise<EditImageResult> {
  const apiKey = requireEnv('AZURE_OPENAI_API_KEY', 'docs 의 Azure 설정을 확인하세요.')
  const bytes = await fs.readFile(opts.imagePath)
  const ext = path.extname(opts.imagePath).toLowerCase()
  const mime = ext === '.png' ? 'image/png' : 'image/jpeg'

  const form = new FormData()
  // Node 의 Blob 은 Uint8Array 를 받는다. 파일명을 넘겨야 Azure 가 형식을 인식한다.
  form.set('image', new Blob([new Uint8Array(bytes)], { type: mime }), path.basename(opts.imagePath))
  form.set('prompt', opts.prompt)
  form.set('model', deploymentName())
  // 얼굴 보존의 핵심 파라미터
  form.set('input_fidelity', 'high')
  form.set('quality', 'high')
  form.set('n', '1')
  form.set('output_format', 'png')
  if (opts.size) form.set('size', opts.size)

  let res: Response
  try {
    // Content-Type 을 직접 넣지 않는다 — FormData 가 boundary 를 만들어야 한다.
    res = await fetch(editsUrl(), { method: 'POST', headers: { 'api-key': apiKey }, body: form })
  } catch (e) {
    throw new AzureImageError(`Azure OpenAI 연결 실패: ${(e as Error).message}`, 0)
  }

  const raw = await res.text()
  let parsed: EditResponse
  try {
    parsed = raw ? (JSON.parse(raw) as EditResponse) : {}
  } catch {
    parsed = { error: { message: raw.slice(0, 300) } }
  }

  if (!res.ok) {
    const code = parsed.error?.code
    const message = parsed.error?.message ?? `HTTP ${res.status}`
    // 필터 차단: code 가 contentFilter 이거나 결과물 차단 메시지가 온다
    if (code === 'contentFilter' || /safety system|was filtered/i.test(message)) {
      logWarn('azure-image', '안전 필터에 막혀 원본을 그대로 사용합니다', {
        file: path.basename(opts.imagePath),
        message,
      })
      throw new ContentFilterError(message)
    }
    logError('azure-image', `이미지 변형 실패: ${message}`, { status: res.status, code })
    throw new AzureImageError(message, res.status, code)
  }

  const b64 = parsed.data?.[0]?.b64_json
  if (!b64) throw new AzureImageError('응답에 이미지 데이터가 없습니다.', res.status)

  await fs.mkdir(opts.outDir, { recursive: true })
  const base = path.basename(opts.imagePath, path.extname(opts.imagePath))
  const outPath = path.join(opts.outDir, `${base}-gen.png`)
  await fs.writeFile(outPath, Buffer.from(b64, 'base64'))

  // 토큰 과금이라 실비용을 알려면 usage 를 남겨야 한다
  logInfo('azure-image', '이미지 변형 완료', {
    file: path.basename(opts.imagePath),
    out: path.basename(outPath),
    inputTokens: parsed.usage?.input_tokens,
    outputTokens: parsed.usage?.output_tokens,
  })

  return {
    path: outPath,
    usage: { inputTokens: parsed.usage?.input_tokens, outputTokens: parsed.usage?.output_tokens },
  }
}
