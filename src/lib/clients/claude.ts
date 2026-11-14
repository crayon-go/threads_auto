/**
 * Claude 텍스트 생성 클라이언트 (AWS Bedrock 우선, 1st party Anthropic API 폴백).
 *
 * 왜 Bedrock 이 기본인가: 사용자가 이미 Bedrock API 키로 Claude 를 쓰고 있어서
 * 새 키 발급 없이 바로 붙는다. `AWS_BEARER_TOKEN_BEDROCK` 이 있으면 Bedrock,
 * 없고 `ANTHROPIC_API_KEY` 가 있으면 1st party 로 자동 전환된다.
 *
 * 과거 Bedrock(ap-northeast-2, global.anthropic.claude-opus-5) 호출에서 관측한 제약.
 * 새 모델/추론 프로파일의 기능 지원을 보증하는 기록은 아니다:
 *
 * 1. **`output_config.format` (구조화 출력) 이 400 으로 거부된다.**
 *    `"output_config.format: Extra inputs are not permitted"`. beta 헤더
 *    `structured-outputs-2025-11-13` / `2026-02-01` 둘 다 같은 오류.
 * 2. **`strict: true` 툴도 거부된다** — `"tools.0.custom.strict: Extra inputs are not permitted"`.
 *    → 그래서 구조화 출력을 **강제 tool_use** 로 구현한다(`tool_choice: {type:'tool'}`).
 *      스키마 강제는 못 하지만 필드 형태는 얻어지고, 검증은 zod 로 우리가 한다.
 * 3. **`thinking: {type:'enabled', budget_tokens}` 은 400.** 에러 메시지가 직접
 *    `Use "thinking.type.adaptive"` 라고 안내한다. `{type:'adaptive'}` 와
 *    `{type:'disabled'}` 만 유효하다.
 * 4. `output_config.effort` 는 받아들여지지만 위 1번 때문에 `format` 과는 같이 못 쓴다.
 * 5. Bedrock 은 token counting·Batch API 를 지원하지 않는다(SDK 타입에서도 제외됨).
 *    prompt caching 은 된다 — 2026-11-14 application inference profile 에서 system 블록 cache_control 로
 *    두 번째 호출이 cache_read_input_tokens 로 잡히는 것을 확인했다 (generateStructured 의 cacheSystem).
 *
 * 모든 Claude 작업은 CLAUDE_MODEL(Opus)을 사용한다. 이전 CLAUDE_FAST_MODEL 분기는 제거했다.
 * Opus 5.5는 thinking disabled와 강제 tool_choice(tool/any)를 거부하므로,
 * adaptive thinking + tool_choice auto + 툴 호출 지시를 공통으로 사용한다.
 * 툴을 호출하지 않은 응답은 invalid_output으로 처리한다.
 *
 * ⚠️ **`@anthropic-ai/sdk` 는 `@anthropic-ai/bedrock-sdk` 와 같은 사본을 써야 한다.**
 * bedrock-sdk 가 `@anthropic-ai/sdk >=0.115.1` 을 요구하는데 최상위가 그보다 낮으면
 * npm 이 bedrock-sdk 안에 사본을 하나 더 설치하고, 그러면 두 개의 다른 `Messages` 타입이
 * 생겨 `messages.create` 가 "not assignable" 로 컴파일을 깬다. 두 패키지를 함께 올려
 * `npm ls @anthropic-ai/sdk` 가 `deduped` 로 나오는 상태를 유지할 것.
 */
import Anthropic from '@anthropic-ai/sdk'
import AnthropicBedrock from '@anthropic-ai/bedrock-sdk'
import type { Message, MessageCreateParamsNonStreaming, MessageParam, Tool } from '@anthropic-ai/sdk/resources/messages'
import type { z } from 'zod'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { claudeBackend, optionalEnv, requireEnv } from '@/lib/env'
import { sanitizeText } from '@/lib/redact'
import { startAiCall, recordAiResponse, finishAiCall } from '@/lib/services/ai-usage'

const REQUEST_TIMEOUT_MS = 120_000
const MAX_RETRY_WAIT_MS = 30_000
let cachedSecret = ''

export class ClaudeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs = 0,
    private readonly retryForbidden = false,
    /** Absent for local/configuration errors; never infer a safe retry from status 0. */
    readonly outcome: 'http_rejection' | 'unknown' | 'invalid_output' | undefined =
      status >= 400 && status < 600 ? 'http_rejection' : undefined,
  ) {
    super(sanitizeText(message, cachedSecret ? [cachedSecret] : []))
    this.name = 'ClaudeError'
  }

  /** Only explicit HTTP failures may retry; lost or invalid output may already be paid for. */
  get retryable(): boolean {
    return !this.retryForbidden && this.outcome === 'http_rejection' && (
      this.status === 408 || this.status === 409 || this.status === 429 ||
      (this.status >= 500 && this.status < 600)
    )
  }
}

/** 키가 아예 없을 때. 호출자는 이 경우 목업으로 폴백하거나 건너뛴다. */
export class ClaudeNotConfiguredError extends ClaudeError {
  constructor() {
    super(
      'Claude 키가 없습니다. .env.local 에 AWS_BEARER_TOKEN_BEDROCK 또는 ANTHROPIC_API_KEY 를 넣어 주세요.',
      0,
    )
    this.name = 'ClaudeNotConfiguredError'
  }

  get retryable(): boolean {
    return false
  }
}

/**
 * 두 클라이언트에서 공통으로 쓰는 부분만 노출한다.
 *
 * `Anthropic | AnthropicBedrock` 유니온을 그대로 들고 다니면 `messages.create` 의
 * 오버로드가 서로 호환되지 않아 "This expression is not callable" 이 난다.
 * Bedrock 쪽 messages 는 `Omit<Messages, 'batches' | 'countTokens'>` 이고
 * (Bedrock 이 Batch·토큰 카운팅을 지원하지 않기 때문) 1st party 의 Messages 는
 * 그 타입에 할당 가능하므로, 이 한 타입으로 양쪽을 받을 수 있다.
 */
type MessagesLike = Omit<Anthropic['messages'], 'batches' | 'countTokens'>

let cached: MessagesLike | null = null
let cachedFor: 'bedrock' | 'anthropic' | null = null

function messages(): MessagesLike {
  const backend = claudeBackend()
  if (backend === 'none') throw new ClaudeNotConfiguredError()
  // 백엔드가 바뀌면(키를 새로 넣고 재시작) 캐시를 버린다
  if (cached && cachedFor === backend) return cached

  cachedSecret = requireEnv(backend === 'bedrock' ? 'AWS_BEARER_TOKEN_BEDROCK' : 'ANTHROPIC_API_KEY')
  cached =
    backend === 'bedrock'
      ? new AnthropicBedrock({
          apiKey: cachedSecret,
          awsRegion: optionalEnv('BEDROCK_REGION') ?? 'ap-northeast-2',
          maxRetries: 0,
          timeout: REQUEST_TIMEOUT_MS,
        }).messages
      : new Anthropic({ apiKey: cachedSecret, maxRetries: 0, timeout: REQUEST_TIMEOUT_MS }).messages
  cachedFor = backend
  return cached
}

export function isClaudeConfigured(): boolean {
  return claudeBackend() !== 'none'
}

/**
 * Configured Bedrock model/profile IDs and application inference profile ARNs pass through unchanged.
 * The application does not source shell profiles; set CLAUDE_MODEL in its own environment.
 */
function model(): string {
  return (
    optionalEnv('CLAUDE_MODEL') ??
    (claudeBackend() === 'bedrock' ? 'global.anthropic.claude-opus-5-5' : 'claude-opus-5-5')
  )
}

export type ImageInput = { base64: string; mediaType: 'image/jpeg' | 'image/png' }

export type GenerateOptions = {
  system?: string
  /** 이미지를 보고 글을 쓸 때 (비전). Bedrock 에서 동작 확인됨. */
  images?: ImageInput[]
  maxTokens?: number
}

function toMessages(prompt: string, images?: ImageInput[]): MessageParam[] {
  if (!images?.length) return [{ role: 'user', content: prompt }]
  return [
    {
      role: 'user',
      content: [
        ...images.map(
          (img) =>
            ({
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                media_type: img.mediaType,
                data: img.base64,
              },
            }),
        ),
        { type: 'text' as const, text: prompt },
      ],
    },
  ]
}

function wrap(e: unknown, outcome?: ClaudeError['outcome']): ClaudeError {
  if (e instanceof ClaudeError) return e
  // Unknown local/programming errors must not become retryable transport errors.
  const status = e instanceof Anthropic.APIError ? (e.status ?? 0) : -1
  const headers = e instanceof Anthropic.APIError ? e.headers : undefined
  const retryAfter = headers?.get('retry-after')
  const retryAfterMs = headers?.get('retry-after-ms')
  const wait = retryAfterMs !== null && retryAfterMs !== undefined && !Number.isNaN(Number(retryAfterMs))
    ? Number(retryAfterMs)
    : retryAfter
      ? (!Number.isNaN(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now())
      : 0
  return new ClaudeError(
    e instanceof Error ? e.message : String(e),
    status,
    Number.isNaN(wait) ? 0 : Math.max(0, wait),
    headers?.get('x-should-retry') === 'false',
    status > 0 ? undefined : outcome ?? (status === 0 ? 'unknown' : undefined),
  )
}

async function request(params: MessageCreateParamsNonStreaming): Promise<Message> {
  const client = messages()
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // SDK timeouts may end at headers. Keep our deadline through body decoding.
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ClaudeError('Claude request timed out', 0, 0, false, 'unknown'))
          controller.abort()
        }, REQUEST_TIMEOUT_MS)
      }),
      client.create(params, { signal: controller.signal, timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 }),
    ])
  } catch (e) {
    // Without an HTTP rejection, dispatch/body failures cannot establish whether generation was billed.
    throw wrap(e, 'unknown')
  } finally {
    clearTimeout(timer)
  }
}

/** 자유 텍스트 한 번 받기. */
export async function generateText(prompt: string, opts: GenerateOptions = {}): Promise<string> {
  const mdl = model()
  const call = startAiCall(mdl, 'text')
  try {
    const res = await request({
      model: mdl,
      max_tokens: opts.maxTokens ?? 2048,
      // Bedrock 은 enabled/budget_tokens 를 거부한다 — adaptive 또는 disabled 만.
      thinking: { type: 'adaptive' },
      ...(opts.system ? { system: opts.system } : {}),
      messages: toMessages(prompt, opts.images),
    })
    recordAiResponse(call, res)
    const text = res.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim()

    if (!text) {
      // stop_reason: 'max_tokens' 로 thinking 만 채우고 끝난 경우가 실제로 관측된다.
      throw new ClaudeError(
        `빈 응답 (stop_reason=${res.stop_reason}). max_tokens 를 늘려 보세요.`,
        0, 0, false, 'invalid_output',
      )
    }
    logInfo('claude', `텍스트 생성 (${mdl})`, {
      in: res.usage.input_tokens,
      out: res.usage.output_tokens,
      stop: res.stop_reason,
    })
    finishAiCall(call, 'success')
    return text
  } catch (e) {
    const err = wrap(e)
    finishAiCall(call, err.outcome ?? 'error', err.message)
    logError('claude', `텍스트 생성 실패: ${err.message}`, { status: err.status, outcome: err.outcome, model: mdl })
    throw err
  }
}

/**
 * 구조화된 값 받기 — **tool_use 로 구현한다.**
 *
 * Bedrock 이 `output_config.format` 과 `strict:true` 를 모두 거부하므로(파일 상단 주석 참고)
 * 스키마를 툴 입력으로 넘기고, 돌아온 입력을 **zod 로 우리가 검증한다.**
 * Opus 호환을 위해 auto + 지시문을 사용하며, 툴을 안 부르면 실패로 구분한다.
 *
 * @param jsonSchema 툴 입력 스키마 (JSON Schema object)
 * @param schema     같은 형태의 zod 스키마 — 응답 검증용
 */
export async function generateStructured<T>(
  prompt: string,
  jsonSchema: Tool.InputSchema,
  schema: z.ZodType<T>,
  opts: GenerateOptions & {
    toolName?: string
    toolDescription?: string
    /**
     * system 을 캐시한다. 같은 지침을 장마다 보내는 일괄 작업(사진 검사)용 — 지침은 system 에,
     * 호출마다 다른 것(사진·이번 사진의 사정)은 prompt 에 둔다. tools → system 이 매번 같아야 캐시가 맞는다.
     */
    cacheSystem?: boolean
  } = {},
): Promise<T> {
  const mdl = model()
  const name = opts.toolName ?? 'respond'
  const call = startAiCall(mdl, name)
  const instruction = `결과는 반드시 \`${name}\` 툴을 한 번 호출해 반환한다. 툴 밖에 답을 쓰지 않는다.`
  const system = [opts.system, instruction].filter(Boolean).join('\n\n')
  try {
    const res = await request({
      model: mdl,
      max_tokens: opts.maxTokens ?? 4096,
      thinking: { type: 'adaptive' },
      ...(system
        ? { system: opts.cacheSystem ? [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }] : system }
        : {}),
      tools: [
        {
          name,
          description: opts.toolDescription ?? '요청된 형식으로 결과를 반환한다.',
          input_schema: jsonSchema,
        },
      ],
      tool_choice: { type: 'auto' },
      messages: toMessages(prompt, opts.images),
    })
    // Capture billed usage before tool/schema validation can reject the response.
    recordAiResponse(call, res)

    const block = res.content.find(
      (b): b is Extract<typeof b, { type: 'tool_use' }> => b.type === 'tool_use' && b.name === name,
    )
    if (!block) {
      const hint = res.stop_reason === 'max_tokens' ? ' max_tokens 를 늘려 보세요.' : ''
      throw new ClaudeError(
        `구조화 응답 없음 (stop_reason=${res.stop_reason}).${hint}`,
        0, 0, false, 'invalid_output',
      )
    }

    const parsed = schema.safeParse(block.input)
    if (!parsed.success) {
      // 강제 tool_use 는 스키마를 "강제"하지 못한다(strict 불가) → 여기서 걸러야 한다.
      throw new ClaudeError(`응답이 스키마와 다릅니다: ${parsed.error.message}`, 0, 0, false, 'invalid_output')
    }

    logInfo('claude', `구조화 생성 (${mdl})`, {
      in: res.usage.input_tokens,
      out: res.usage.output_tokens,
      ...(res.usage.cache_read_input_tokens ? { cacheRead: res.usage.cache_read_input_tokens } : {}),
      ...(res.usage.cache_creation_input_tokens ? { cacheWrite: res.usage.cache_creation_input_tokens } : {}),
      tool: name,
    })
    finishAiCall(call, 'success')
    return parsed.data
  } catch (e) {
    const err = wrap(e)
    finishAiCall(call, err.outcome ?? 'error', err.message)
    logError('claude', `구조화 생성 실패: ${err.message}`, { status: err.status, outcome: err.outcome, model: mdl })
    throw err
  }
}

/** 뒤에서 도는 생성에서 Bedrock 과부하(503·529)를 넘기기 위한 대기. 1~2분 이어지는 장애가 실제로 있었다 (2026-10-29). */
const OVERLOAD_WAITS_MS = [10_000, 30_000, 60_000]

export type RetryOptions = {
  /**
   * 사람이 화면에서 기다리지 않는 작업(주제 묶음·스케줄러 생성)용. 503·529 만 10초 → 30초 → 60초 기다려
   * 최대 4번 시도한다. 다른 오류는 기존과 같다.
   */
  patient?: boolean
  /** 긴 대기 중에도 취소·변경을 1초 안에 알아채도록 대기 사이사이 부른다. 던지면 그대로 멈춘다. */
  check?: () => void
}

const isOverload = (err: ClaudeError) => err.status === 503 || err.status === 529

async function pause(ms: number, check?: () => void): Promise<void> {
  for (let left = ms; left > 0; left -= 1000) {
    check?.()
    await new Promise((r) => setTimeout(r, Math.min(1000, left)))
  }
  check?.()
}

/** Retry explicit HTTP rejections only, never paid-output repair; at most three attempts and 30s total backoff (patient overload: four attempts, 100s). */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, opts: RetryOptions = {}): Promise<T> {
  attempts = Math.min(3, Math.max(1, Math.trunc(attempts) || 1))
  let waitedMs = 0
  let last: unknown
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      last = e
      const err = wrap(e)
      if (!(e instanceof ClaudeError) || !err.retryable) throw err
      const overload = opts.patient === true && isOverload(err)
      const tries = overload ? OVERLOAD_WAITS_MS.length + 1 : attempts
      if (i >= tries - 1) break
      const waitMs = overload ? Math.max(OVERLOAD_WAITS_MS[i], err.retryAfterMs) : Math.max(1000 * 2 ** i, err.retryAfterMs)
      const cap = overload ? OVERLOAD_WAITS_MS.reduce((sum, ms) => sum + ms, 0) : MAX_RETRY_WAIT_MS
      if (!Number.isFinite(waitMs) || waitedMs + waitMs > cap) throw err
      waitedMs += waitMs
      logWarn('claude', `재시도 ${i + 1}/${tries - 1} (${waitMs}ms 후): ${err.message}`)
      await pause(waitMs, opts.check)
    }
  }
  throw wrap(last)
}

/** 설정 화면의 연결 테스트 버튼용. 실제로 1회 호출해 본다. */
export async function testConnection(): Promise<{ ok: boolean; detail: string }> {
  try {
    // 기본 모델은 thinking 을 끌 수 없으므로 thinking 몫까지 여유를 둔다.
    const text = await generateText('연결 확인용입니다. "안녕하세요" 라고만 답해 주세요.', {
      maxTokens: 1024,
    })
    return { ok: true, detail: `${claudeBackend()} / ${model()} → ${text.slice(0, 40)}` }
  } catch (e) {
    const err = wrap(e)
    return { ok: false, detail: `${err.message} (status ${err.status})` }
  }
}
