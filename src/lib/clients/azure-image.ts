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
  /** 저장된 결과 파일 경로 (n>1 이면 첫 번째) */
  path: string
  /** 저장된 결과 전체. n=1 이면 [path] 하나다. */
  paths: string[]
  usage?: { inputTokens?: number; outputTokens?: number }
}

export type ImageQuality = 'low' | 'medium' | 'high'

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
  /** 배포명 override. 생략하면 .env 의 AZURE_OPENAI_DEPLOYMENT. */
  model?: string
  /**
   * 한 번에 만들 장수 (1~8).
   *
   * **한 번의 API 호출로 처리된다** — 실측에서 n=8(low) 43초, n=2(high) 125초로
   * 시간이 장수에 비례해 늘지 않는다. 그래서 8장을 8번 부르지 않고 n=8 로 보낸다.
   */
  n?: number
  /** 'low' 는 1장 ~$0.006·빠름, 'high' 는 1장 ~$0.21·느림 (실측). 기본 high. */
  quality?: ImageQuality
  /** 결과 파일 이름 접두사. 생략하면 원본 파일명. */
  outBasename?: string
  /**
   * 취소 신호. 사용자가 변형을 취소하거나 사진을 지우면 진행 중인 요청을 끊는다 —
   * 2분짜리 호출을 끝까지 기다렸다가 결과를 버리는 것보다 낫다. 끊긴 요청은
   * 재시도하지 않고 AbortError 를 그대로 던진다.
   */
  signal?: AbortSignal
}

/** 취소 신호로 끊긴 오류인지. fetch 는 DOMException(name='AbortError') 을 던진다. */
export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError'
}

/** 기다리는 동안 취소되면 바로 깨어난다 — 재시도 대기 45초를 취소 뒤에도 잠자지 않게. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('중단됨', 'AbortError'))
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(id)
      reject(signal?.reason ?? new DOMException('중단됨', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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
      // 사용자가 끊은 것은 실패가 아니다 — 재시도하지 않는다
      if (isAbortError(e) || opts.signal?.aborted) throw e
      // 필터 차단은 재시도해도 같은 결과다
      if (e instanceof ContentFilterError) throw e
      if (e instanceof AzureImageError && !e.retryable) throw e
      if (attempt < maxAttempts) {
        // 쿼터가 분당 5장이라 넉넉히 기다린다
        const waitMs = 15_000 * attempt
        logWarn('azure-image', `변형 실패 — ${waitMs / 1000}초 후 재시도 (${attempt}/${maxAttempts})`, {
          error: e instanceof Error ? e.message : String(e),
        })
        await sleep(waitMs, opts.signal)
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
  form.set('model', opts.model?.trim() || deploymentName())
  // 얼굴 보존의 핵심 파라미터
  form.set('input_fidelity', 'high')
  form.set('quality', opts.quality ?? 'high')
  // 상한 8은 API 제한이 아니라 이 앱의 UI 상한이다 (1~8 선택)
  const count = Math.min(8, Math.max(1, Math.trunc(opts.n ?? 1)))
  form.set('n', String(count))
  form.set('output_format', 'png')
  if (opts.size) form.set('size', opts.size)

  let res: Response
  try {
    // Content-Type 을 직접 넣지 않는다 — FormData 가 boundary 를 만들어야 한다.
    res = await fetch(editsUrl(), {
      method: 'POST',
      headers: { 'api-key': apiKey },
      body: form,
      signal: opts.signal,
    })
  } catch (e) {
    if (isAbortError(e)) throw e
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

  const images = (parsed.data ?? [])
    .map((d) => d.b64_json)
    .filter((b): b is string => Boolean(b))
  if (images.length === 0) throw new AzureImageError('응답에 이미지 데이터가 없습니다.', res.status)

  await fs.mkdir(opts.outDir, { recursive: true })
  const base = opts.outBasename ?? path.basename(opts.imagePath, path.extname(opts.imagePath))
  // n=1 은 기존 파일명 규칙(`-gen.png`)을 유지한다 — media-manager 의 variationPath 가
  // 이 이름으로 캐시를 찾으므로 바꾸면 기존 변형본을 못 찾는다.
  const paths = await Promise.all(
    images.map(async (b64, i) => {
      const name = images.length === 1 ? `${base}-gen.png` : `${base}-gen-${i + 1}.png`
      const outPath = path.join(opts.outDir, name)
      await fs.writeFile(outPath, Buffer.from(b64, 'base64'))
      return outPath
    }),
  )

  // 토큰 과금이라 실비용을 알려면 usage 를 남겨야 한다
  logInfo('azure-image', `이미지 생성 완료 (${paths.length}장)`, {
    file: path.basename(opts.imagePath),
    out: paths.map((p) => path.basename(p)),
    inputTokens: parsed.usage?.input_tokens,
    outputTokens: parsed.usage?.output_tokens,
  })

  return {
    path: paths[0],
    paths,
    usage: { inputTokens: parsed.usage?.input_tokens, outputTokens: parsed.usage?.output_tokens },
  }
}

/* ── 사용 가능한 모델 목록 ─────────────────────────────────── */

export type ImageModel = { deployment: string; model: string }

/**
 * 이 Azure 리소스에 **실제로 배포된** 이미지 모델을 조회한다.
 *
 * 하드코딩하지 않는 이유: 배포 이름은 리소스마다 다르고, 새 모델(gpt-image-1.5 등)이
 * 추가되면 코드를 고쳐야 한다. 목록 API 가 있으므로 물어본다.
 * 이 경로만 구식 `2023-03-15-preview` api-version 을 쓴다 (v1 에는 대응 경로가 없다).
 */
export async function listImageModels(): Promise<ImageModel[]> {
  const endpoint = requireEnv('AZURE_OPENAI_ENDPOINT').replace(/\/+$/, '')
  const apiKey = requireEnv('AZURE_OPENAI_API_KEY')
  const res = await fetch(`${endpoint}/openai/deployments?api-version=2023-03-15-preview`, {
    headers: { 'api-key': apiKey },
  })
  if (!res.ok) {
    throw new AzureImageError(`배포 목록을 가져오지 못했습니다 (HTTP ${res.status})`, res.status)
  }
  const body = (await res.json()) as { data?: { id?: string; model?: string }[] }
  return (body.data ?? [])
    .filter((d) => d.id && /image/i.test(d.model ?? d.id ?? ''))
    .map((d) => ({ deployment: d.id as string, model: d.model ?? (d.id as string) }))
    .sort((a, b) => a.deployment.localeCompare(b.deployment))
}
