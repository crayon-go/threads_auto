/**
 * Azure OpenAI 이미지 편집 클라이언트. 배포명은 환경 설정에서 선택한다.
 *
 * 호출 경로는 DB 설정 image_provider 로 고른다 (화면에는 없다 — 운영 중 바꿀 일이 없어 숨겼다).
 * - `ftllab`(기본): FTL Lab APIM 게이트웨이를 거친다. `POST {FTLLAB_APIM_BASE_URL}/images/edits`,
 *   헤더는 `Ocp-Apim-Subscription-Key`, api-version 쿼리 없음. 배포는 body 의 `model` 로 넘긴다
 *   (sunburst 기본, flare 폴백). 2026-10-24 에는 edits 가 404 였고 2026-10-28 부터 열렸다.
 *   편집 응답에는 x-ms-deployment-name 헤더가 없으므로 처리 배포는 요청한 model 로 기록한다.
 * - `azure`: Azure 리소스에 직접 붙는 예전 경로. 헤더는 `api-key`.
 *
 * 설계 근거 (공식 문서 확인 사항)
 * - **v1 preview 경로**를 쓴다: `POST {endpoint}/openai/v1/images/edits?api-version=preview`.
 *   구식 `deployments/{d}/images/edits` 경로는 size 가 고정 enum(1024x1024 등)이라
 *   배포명은 body 의 `model` 로 넘긴다. 새 배포의 파라미터 지원은 별도 확인이 필요하다.
 * - 기존 배포에는 `input_fidelity: "high"`를 보낸다. gpt-image-2.5 계열(sunburst·flare)은 이 필드를
 *   거부하므로 제외한다.
 *   원본 보존은 프롬프트와 결과 검토가 필요하며 파라미터만으로 보장하지 않는다.
 * - multipart/form-data 지만 **Content-Type 헤더를 직접 세팅하지 않는다** — FormData 가
 *   boundary 를 만들어야 한다. 헤더는 인증 헤더 하나만 넣는다.
 * - 응답은 항상 base64(`data[0].b64_json`). gpt-image 계열은 URL 을 주지 않는다.
 * - 콘텐츠 필터 에러는 chat 과 형태가 다르다: `{"error":{"code":"contentFilter",...}}` (camelCase).
 *   이 경우 자동 재시도를 중단한다. 원본 사진 게시를 허용하는 의미는 아니다.
 * - 기본 쿼터가 5 images/min 이라 429 는 정상적으로 발생한다 → 백오프 재시도.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { optionalEnv, requireEnv } from '@/lib/env'
import { getSetting } from '@/lib/settings'
import { sanitizeText } from '@/lib/redact'

const EDIT_TIMEOUT_MS = 10 * 60_000
const LIST_TIMEOUT_MS = 30_000
const MAX_RETRY_WAIT_MS = 60_000

/** 변형이 안전 필터에 막힌 경우. 자동 재시도하지 않는다. */
export class ContentFilterError extends Error {
  constructor(message: string) {
    super(sanitizeText(message))
    this.name = 'ContentFilterError'
  }
}

export class AzureImageError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterMs = 0,
  ) {
    super(sanitizeText(message))
    this.name = 'AzureImageError'
  }

  /** 쿼터(5 images/min) 또는 일시적 서버 오류 — 재시도할 만하다. */
  get retryable(): boolean {
    return this.status === 429 || (this.status >= 500 && this.status < 600)
  }
}

const DEFAULT_DEPLOYMENT = 'gpt-image-2.5-sunburst'

export type ImageProvider = 'azure' | 'ftllab'

/** 설정 화면에서 고른다. 알 수 없는 값은 null — 의도와 다른 경로에 키를 보내지 않게 미설정으로 본다. */
export function imageProvider(): ImageProvider | null {
  const value = getSetting('image_provider')?.trim() || 'ftllab'
  return value === 'azure' || value === 'ftllab' ? value : null
}

/** 설정 안내 문구에 보여 줄 필수 환경변수 이름. */
export function imageEnvNames(): string[] {
  return imageProvider() === 'ftllab'
    ? ['FTLLAB_APIM_KEY', 'FTLLAB_APIM_BASE_URL']
    : ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT']
}

export function isAzureImageConfigured(): boolean {
  return imageProvider() !== null && imageEnvNames().every((name) => optionalEnv(name))
}

/**
 * 설정된 배포명 목록. 첫 번째가 기본이다.
 * - ftllab: 설정의 image_deployments (쉼표 구분, 비면 gpt-image-2.5-sunburst)
 * - azure: AZURE_OPENAI_DEPLOYMENT, _DEPLOYMENT_2
 */
export function imageDeployments(): string[] {
  const names = imageProvider() === 'ftllab'
    ? (getSetting('image_deployments').trim() || DEFAULT_DEPLOYMENT).split(',')
    : [optionalEnv('AZURE_OPENAI_DEPLOYMENT'), optionalEnv('AZURE_OPENAI_DEPLOYMENT_2')]
  return [...new Set(names.map((name) => name?.trim()).filter((name): name is string => !!name))]
}

function deploymentName(): string {
  return imageDeployments()[0] ?? DEFAULT_DEPLOYMENT
}

function resourceEndpoint(): string {
  const endpoint = new URL(requireEnv('AZURE_OPENAI_ENDPOINT'))
  const pathname = endpoint.pathname.replace(/\/+$/, '')
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !['', '/openai/v1', '/openai/v1/images/generations', '/openai/v1/images/edits'].includes(pathname)) {
    throw new AzureImageError('Azure endpoint must be an HTTPS resource or v1 image API URL without credentials or query parameters.', 400)
  }
  return endpoint.origin
}

/** 게이트웨이의 `/openai/v1` 까지. 끝의 / 는 떼고, 자격증명·쿼리가 붙은 주소는 거부한다. */
function gatewayBase(): string {
  const base = new URL(requireEnv('FTLLAB_APIM_BASE_URL'))
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new AzureImageError('Gateway URL must be HTTPS without credentials or query parameters.', 400)
  }
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}`
}

function editsUrl(): string {
  if (imageProvider() === 'ftllab') return `${gatewayBase()}/images/edits`
  // api-version 은 v1 경로에서 'preview' 고정이다. 예전 날짜 버전이 들어와도 무시한다.
  // Generations URLs identify the resource; source-photo workflows must still use edits.
  return `${resourceEndpoint()}/openai/v1/images/edits?api-version=preview`
}

/** 경로별 키와 인증 헤더. 게이트웨이는 api-key 헤더를 쓰지 않는다. */
function credentials(): { apiKey: string; headers: Record<string, string> } {
  if (imageProvider() === 'ftllab') {
    const apiKey = requireEnv('FTLLAB_APIM_KEY', 'FTL Lab 게이트웨이 구독 키를 설정하세요.')
    return { apiKey, headers: { 'Ocp-Apim-Subscription-Key': apiKey } }
  }
  const apiKey = requireEnv('AZURE_OPENAI_API_KEY', 'docs 의 Azure 설정을 확인하세요.')
  return { apiKey, headers: { 'api-key': apiKey } }
}

type EditResponse = {
  data?: { b64_json?: string }[]
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }
  error?: { code?: string; message?: string }
  /** APIM 자체 오류(경로 없음 등)는 `{ statusCode, message }` 형태로 온다. */
  message?: string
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
  /**
   * 함께 보낼 참고 이미지 (페르소나 기준 얼굴 등). 있으면 `image[]` 로 대상 사진을 맨 앞에, 참고 이미지를 뒤에 붙인다.
   * 2026-10-28 FTL Lab 게이트웨이에서 4장(대상 + 기준 얼굴 3장)이 동작하는 것을 확인했다.
   */
  referencePaths?: string[]
  prompt: string
  /** 결과를 저장할 디렉토리 */
  outDir: string
  /** '1024x1024' 형태. 생략하면 모델이 정한다. */
  size?: string
  /** 최대 재시도 횟수 (429 대비) */
  maxAttempts?: number
  /** 배포명 override. 생략하면 imageDeployments() 의 첫 번째. */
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
  /**
   * 실제 편집 파이프라인과 모든 파일 작업이 끝나면 이행되는 Promise를 동기적으로 전달한다.
   * 전달된 Promise는 거부되지 않는다. 취소로 editImage가 먼저 끝나도 정리는 이 Promise 뒤에 한다.
   */
  onWorkSettled?: (work: Promise<unknown>) => void
}

/** 취소 신호로 끊긴 오류인지. fetch 는 DOMException(name='AbortError') 을 던진다. */
export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError'
}

/** 기다리는 동안 취소되면 바로 깨어난다 — 재시도 대기 45초를 취소 뒤에도 잠자지 않게. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Request cancelled', 'AbortError'))
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(id)
      reject(new DOMException('Request cancelled', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function request(url: string, init: RequestInit, timeoutMs: number, apiKey: string): Promise<{ res: Response; raw: string }> {
  const controller = new AbortController()
  const signal = init.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(new DOMException('Request cancelled', 'AbortError'))
          controller.abort()
        }
        if (signal?.aborted) return onAbort()
        signal?.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          reject(new AzureImageError('Azure request timed out; outcome unknown', 0, 'TIMEOUT'))
          controller.abort()
        }, timeoutMs)
      }),
      (async () => {
        if (controller.signal.aborted) throw new DOMException('Request cancelled', 'AbortError')
        // Never forward API keys or source images to a redirect target.
        const res = await fetch(url, { ...init, redirect: 'error', signal: controller.signal })
        // The deadline includes body consumption, even if fetch already returned headers.
        return { res, raw: await res.text() }
      })(),
    ])
  } catch (e) {
    if (signal?.aborted) throw new DOMException('Request cancelled', 'AbortError')
    if (e instanceof AzureImageError) throw e
    // The server may have generated a paid image before the connection failed.
    throw new AzureImageError(
      sanitizeText(`Azure request failed; outcome unknown: ${e instanceof Error ? e.message : String(e)}`, [apiKey]),
      0,
      'OUTCOME_UNKNOWN',
    )
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 이미지를 편집한다.
 *
 * @throws ContentFilterError 안전 필터에 막힌 경우
 * @throws AzureImageError 그 외 API 오류
 */
export async function editImage(opts: EditImageOptions): Promise<EditImageResult> {
  const maxAttempts = Math.min(3, Math.max(1, Math.trunc(opts.maxAttempts ?? 3) || 1))
  const deadline = Date.now() + EDIT_TIMEOUT_MS
  const controller = new AbortController()
  const cancel = () => controller.abort(new DOMException('Request cancelled', 'AbortError'))
  const timeout = () => controller.abort(new AzureImageError('Azure edit deadline exceeded', 0, 'TIMEOUT'))
  const timer = setTimeout(timeout, EDIT_TIMEOUT_MS)
  const checkActive = () => {
    if (Date.now() >= deadline) timeout()
    controller.signal.throwIfAborted()
  }
  let onStop: (() => void) | undefined
  try {
    const stopped = new Promise<never>((_, reject) => {
      onStop = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', onStop, { once: true })
      if (opts.signal?.aborted) cancel()
      else opts.signal?.addEventListener('abort', cancel, { once: true })
    })
    const work = (async () => {
      let waitedMs = 0
      for (let attempt = 1; ; attempt++) {
        checkActive()
        try {
          const result = await editImageOnce({ ...opts, signal: controller.signal }, deadline, checkActive)
          checkActive()
          return result
        } catch (e) {
          checkActive()
          if (!(e instanceof AzureImageError) || !e.retryable || attempt >= maxAttempts) throw e
          // 쿼터가 분당 5장이라 넉넉히 기다린다
          const waitMs = Math.max(15_000 * attempt, e.retryAfterMs)
          if (!Number.isFinite(waitMs) || waitedMs + waitMs > MAX_RETRY_WAIT_MS || waitMs >= deadline - Date.now()) throw e
          waitedMs += waitMs
          logWarn('azure-image', `변형 실패 — ${waitMs / 1000}초 후 재시도 (${attempt}/${maxAttempts})`, {
            error: e.message,
          })
          await sleep(waitMs, controller.signal)
        }
      }
    })()
    const response = Promise.race([stopped, work])
    try {
      opts.onWorkSettled?.(work.then(() => undefined, () => undefined))
    } catch (error) {
      cancel()
      await response.catch(() => {})
      throw error
    }
    const result = await response
    checkActive()
    return result
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', cancel)
    if (onStop) controller.signal.removeEventListener('abort', onStop)
  }
}

async function editImageOnce(opts: EditImageOptions, deadline: number, checkActive: () => void): Promise<EditImageResult> {
  checkActive()
  const { apiKey, headers } = credentials()
  const bytes = await fs.readFile(opts.imagePath)
  checkActive()
  const ext = path.extname(opts.imagePath).toLowerCase()
  const mime = ext === '.png' ? 'image/png' : 'image/jpeg'

  const form = new FormData()
  // Node 의 Blob 은 Uint8Array 를 받는다. 파일명을 넘겨야 Azure 가 형식을 인식한다.
  const blob = (b: Buffer, file: string) =>
    new Blob([new Uint8Array(b)], { type: path.extname(file).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg' })
  if (opts.referencePaths?.length) {
    form.append('image[]', blob(bytes, opts.imagePath), path.basename(opts.imagePath))
    for (const ref of opts.referencePaths) {
      const refBytes = await fs.readFile(ref)
      checkActive()
      form.append('image[]', blob(refBytes, ref), path.basename(ref))
    }
  } else {
    form.set('image', new Blob([new Uint8Array(bytes)], { type: mime }), path.basename(opts.imagePath))
  }
  form.set('prompt', opts.prompt)
  const model = opts.model?.trim() || deploymentName()
  form.set('model', model)
  // gpt-image-2.5 (sunburst, flare) rejects this field with invalid_input_fidelity_model; retain it for existing deployments.
  if (!model.startsWith('gpt-image-2.5-')) form.set('input_fidelity', 'high')
  form.set('quality', opts.quality ?? 'high')
  // 상한 8은 API 제한이 아니라 이 앱의 UI 상한이다 (1~8 선택)
  const count = Math.min(8, Math.max(1, Math.trunc(opts.n ?? 1)))
  form.set('n', String(count))
  form.set('output_format', 'png')
  if (opts.size) form.set('size', opts.size)

  checkActive()
  const remainingMs = deadline - Date.now()
  // Content-Type 을 직접 넣지 않는다 — FormData 가 boundary 를 만들어야 한다.
  const { res, raw } = await request(editsUrl(), {
    method: 'POST',
    headers,
    body: form,
    signal: opts.signal,
  }, remainingMs, apiKey)
  checkActive()

  let parsed: EditResponse
  try {
    parsed = raw ? (JSON.parse(raw) as EditResponse) : {}
    if (!parsed || typeof parsed !== 'object') parsed = {}
  } catch {
    parsed = { error: { message: sanitizeText(raw, [apiKey]).slice(0, 300) } }
  }

  if (!res.ok) {
    const code = typeof parsed.error?.code === 'string' ? sanitizeText(parsed.error.code, [apiKey]) : undefined
    const message = sanitizeText(String(parsed.error?.message ?? parsed.message ?? `HTTP ${res.status}`), [apiKey])
    // 필터 차단: code 가 contentFilter 이거나 결과물 차단 메시지가 온다
    if (code === 'contentFilter' || /safety system|was filtered/i.test(message)) {
      logWarn('azure-image', '이미지 생성이 안전 필터에 막혀 자동 재시도를 중단합니다', {
        file: path.basename(opts.imagePath),
        message,
      })
      throw new ContentFilterError(message)
    }
    logError('azure-image', `이미지 변형 실패: ${message}`, { status: res.status, code })
    const retryAfter = res.headers.get('retry-after')
    const retryAfterMs = res.headers.get('retry-after-ms')
    const wait = retryAfterMs !== null && !Number.isNaN(Number(retryAfterMs))
      ? Number(retryAfterMs)
      : retryAfter
        ? (!Number.isNaN(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now())
        : 0
    throw new AzureImageError(message, res.status, code, Number.isNaN(wait) ? 0 : Math.max(0, wait))
  }

  const images = (parsed.data ?? [])
    .map((d) => d.b64_json)
    .filter((b): b is string => Boolean(b))
  if (images.length === 0) throw new AzureImageError('응답에 이미지 데이터가 없습니다.', res.status)

  checkActive()
  await fs.mkdir(opts.outDir, { recursive: true })
  checkActive()
  const base = opts.outBasename ?? path.basename(opts.imagePath, path.extname(opts.imagePath))
  // n=1 은 기존 파일명 규칙(`-gen.png`)을 유지한다 — media-manager 의 variationPath 가
  // 이 이름으로 캐시를 찾으므로 바꾸면 기존 변형본을 못 찾는다.
  // One rejected write must not report settlement while sibling writes still use outDir.
  const writes = await Promise.allSettled(
    images.map(async (b64, i) => {
      const name = images.length === 1 ? `${base}-gen.png` : `${base}-gen-${i + 1}.png`
      const outPath = path.join(opts.outDir, name)
      checkActive()
      // Dispatched disk writes may finish, but must not report success after cancellation.
      await fs.writeFile(outPath, Buffer.from(b64, 'base64'))
      checkActive()
      return outPath
    }),
  )
  checkActive()
  const paths = writes.map((write) => {
    if (write.status === 'rejected') throw write.reason
    return write.value
  })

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
 * Azure 직접 경로 전용이다 — FTL Lab 게이트웨이에는 목록 API 가 없다(/models·/deployments 404).
 */
export async function listImageModels(): Promise<ImageModel[]> {
  const endpoint = resourceEndpoint()
  const apiKey = requireEnv('AZURE_OPENAI_API_KEY')
  const { res, raw } = await request(`${endpoint}/openai/deployments?api-version=2023-03-15-preview`, {
    headers: { 'api-key': apiKey },
  }, LIST_TIMEOUT_MS, apiKey)
  if (!res.ok) {
    throw new AzureImageError(`배포 목록을 가져오지 못했습니다 (HTTP ${res.status})`, res.status)
  }
  let body: { data?: { id?: string; model?: string }[] }
  try {
    body = JSON.parse(raw)
    if (!body || !Array.isArray(body.data)) throw new Error('Invalid deployment list')
  } catch {
    throw new AzureImageError('Invalid deployment list response', res.status, 'INVALID_RESPONSE')
  }
  return (body.data ?? [])
    .filter((d) => d.id && /image/i.test(d.model ?? d.id ?? ''))
    .map((d) => ({ deployment: d.id as string, model: d.model ?? (d.id as string) }))
    .sort((a, b) => a.deployment.localeCompare(b.deployment))
}
