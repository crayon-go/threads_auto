import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { db } from './setup'
import { setSettings } from '@/lib/settings'
import { batchUsage, withAiContext } from '../src/lib/services/ai-usage'

const fake = vi.hoisted(() => {
  class APIError extends Error {
    constructor(message: string, readonly status?: number, readonly headers = new Headers()) {
      super(message)
    }
  }
  return {
    APIError,
    env: {} as Record<string, string>,
    backend: vi.fn<() => 'anthropic' | 'bedrock' | 'none'>(),
    anthropic: vi.fn(), bedrock: vi.fn(), create: vi.fn(),
    fetch: vi.fn<typeof fetch>(),
    readFile: vi.fn(), mkdir: vi.fn(), writeFile: vi.fn(),
    logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn(),
    sanitize: vi.fn((value: string, secrets: string[] = []) => {
      for (const secret of secrets) if (secret) value = value.split(secret).join('[REDACTED]')
      return value
    }),
  }
})

vi.mock('@anthropic-ai/sdk', () => ({ default: class {
  static APIError = fake.APIError
  messages = { create: fake.create }
  constructor(options: unknown) { fake.anthropic(options) }
} }))
vi.mock('@anthropic-ai/bedrock-sdk', () => ({ default: class {
  messages = { create: fake.create }
  constructor(options: unknown) { fake.bedrock(options) }
} }))
vi.mock('@/lib/env', () => ({
  claudeBackend: fake.backend,
  optionalEnv: (key: string) => fake.env[key],
  requireEnv: (key: string) => {
    if (key in fake.env) return fake.env[key]
    const values: Record<string, string> = {
      ANTHROPIC_API_KEY: 'synthetic-anthropic-secret',
      AWS_BEARER_TOKEN_BEDROCK: 'synthetic-bedrock-secret',
      AZURE_OPENAI_API_KEY: 'synthetic-azure-secret',
      AZURE_OPENAI_ENDPOINT: 'https://azure.invalid',
      FTLLAB_APIM_KEY: 'synthetic-gateway-secret',
      FTLLAB_APIM_BASE_URL: 'https://gateway.invalid/openai/v1',
    }
    if (!(key in values)) throw new Error(`Unexpected setting: ${key}`)
    return values[key]
  },
}))
vi.mock('node:fs/promises', () => ({ default: {
  readFile: fake.readFile, mkdir: fake.mkdir, writeFile: fake.writeFile,
} }))
vi.mock('@/lib/activity-log', () => ({
  logInfo: fake.logInfo, logWarn: fake.logWarn, logError: fake.logError,
}))
// Test the redaction contract without allowing the shared sanitizer to inspect env.
vi.mock('@/lib/redact', () => ({ sanitizeText: fake.sanitize }))

let claude: typeof import('../src/lib/clients/claude')
let azure: typeof import('../src/lib/clients/azure-image')
const edit = { imagePath: '/synthetic/photo.png', outDir: '/synthetic/out', prompt: 'Edit' }
const imageBody = { data: [{ b64_json: 'aW1hZ2U=' }] }
const textBody = {
  content: [{ type: 'text', text: 'Hello' }],
  usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn',
}
const never = () => new Promise<never>(() => {})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
function response(status: number, body: unknown = imageBody, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), { status, headers })
}
function hangingBody() {
  const res = response(200)
  vi.spyOn(res, 'text').mockImplementation(never)
  return res
}

beforeEach(async () => {
  vi.resetModules()
  fake.env = {}
  fake.backend.mockReturnValue('anthropic')
  fake.create.mockReset().mockResolvedValue(textBody)
  fake.fetch.mockReset().mockImplementation(async () => response(200))
  fake.readFile.mockReset().mockResolvedValue(Buffer.from('synthetic image'))
  fake.mkdir.mockReset().mockResolvedValue(undefined)
  fake.writeFile.mockReset().mockResolvedValue(undefined)
  vi.spyOn(globalThis, 'fetch').mockImplementation(fake.fetch)
  // Aliases intentionally stay blocked by the shared harness.
  claude = await import('../src/lib/clients/claude')
  azure = await import('../src/lib/clients/azure-image')
})

afterEach(() => {
  vi.mocked(globalThis.fetch).mockRestore()
})

describe('Claude request bounds', () => {
  it('uses the configured Opus identifier for every request and ignores the obsolete fast model', async () => {
    fake.backend.mockReturnValue('bedrock')
    fake.env.BEDROCK_REGION = 'us-east-1'
    for (const profile of ['global.anthropic.claude-opus-5-5', 'arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/synthetic-opus']) {
      fake.env.CLAUDE_MODEL = profile
      await claude.generateText('Synthetic prompt')
      expect(fake.create).toHaveBeenLastCalledWith(expect.objectContaining({ model: profile }), expect.anything())
    }
    fake.env.CLAUDE_FAST_MODEL = 'arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/synthetic-fast'
    fake.create.mockResolvedValueOnce({ ...textBody, content: [{ type: 'tool_use', name: 'respond', input: {} }] })
    const legacy = { tier: 'fast', think: false, toolName: 'respond' }
    await claude.generateStructured('Synthetic prompt', { type: 'object' }, z.object({}), legacy)
    expect(fake.create).toHaveBeenLastCalledWith(expect.objectContaining({ model: fake.env.CLAUDE_MODEL,
      thinking: { type: 'adaptive' }, tool_choice: { type: 'auto' } }), expect.anything())
    expect(fake.bedrock).toHaveBeenCalledWith(expect.objectContaining({ awsRegion: 'us-east-1' }))
  })

  it('never sends disabled thinking or forced tool_choice, even with stale fast-tier options', async () => {
    const toolBody = { ...textBody, content: [{ type: 'tool_use', name: 'respond', input: {} }] }
    const lastParams = () => fake.create.mock.calls.at(-1)![0]
    fake.create.mockResolvedValue(toolBody)

    const legacy = { tier: 'fast', think: false, system: 'Base' }
    await claude.generateStructured('Prompt', { type: 'object' }, z.object({}), legacy)
    expect(lastParams()).toMatchObject({ thinking: { type: 'adaptive' }, tool_choice: { type: 'auto' } })
    expect(lastParams().system).toMatch(/^Base\n\n.*`respond`/)
    fake.create.mockResolvedValueOnce(textBody)
    await claude.generateText('Prompt', legacy)
    expect(lastParams()).toMatchObject({ thinking: { type: 'adaptive' } })

    fake.env.CLAUDE_FAST_MODEL = 'synthetic-haiku'
    await claude.generateStructured('Prompt', { type: 'object' }, z.object({}), legacy)
    expect(lastParams()).toMatchObject({
      model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, tool_choice: { type: 'auto' },
    })
    expect(lastParams().system).toMatch(/^Base\n\n.*`respond`/)
  })

  it('reports a main-model answer without the tool as invalid output', async () => {
    await expect(claude.generateStructured('Prompt', { type: 'object' }, z.object({}))).rejects.toMatchObject({
      outcome: 'invalid_output', retryable: false,
    })
    expect(db.prepare('SELECT status,input_tokens,output_tokens FROM ai_calls').get()).toEqual({ status: 'invalid_output', input_tokens: 1, output_tokens: 1 })
  })

  it('retains usage from a malformed structured response and attributes concurrent calls to their own batch', async () => {
    const gate = deferred<typeof textBody>()
    fake.create.mockReturnValueOnce(gate.promise).mockResolvedValueOnce({ ...textBody,
      usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
      content: [{ type: 'tool_use', name: 'respond', input: { valid: 'not boolean' } }],
    })
    const first = withAiContext({ batchId: 101, postId: 11 }, () => claude.generateText('First'))
    await expect(withAiContext({ batchId: 202, postId: 22 }, () => claude.generateStructured('Second', { type: 'object' }, z.object({ valid: z.boolean() }))))
      .rejects.toMatchObject({ outcome: 'invalid_output' })
    gate.resolve(textBody)
    await first
    expect(batchUsage(101)).toMatchObject({ calls: 1, failed: 0, input: 1, output: 1 })
    expect(batchUsage(202)).toMatchObject({ calls: 1, failed: 1, input: 20, output: 5, cacheRead: 7, cacheWrite: 3, unrecorded: 0 })
    expect(db.prepare('SELECT batch_id,post_id FROM ai_calls ORDER BY id').all()).toEqual([{ batch_id: 101, post_id: 11 }, { batch_id: 202, post_id: 22 }])
  })

  it('does not turn a telemetry storage failure into a repeated paid generation', async () => {
    db.exec("CREATE TEMP TRIGGER fail_ai_history BEFORE INSERT ON ai_calls BEGIN SELECT RAISE(ABORT,'Synthetic history failure'); END")
    expect(await claude.generateText('Hello')).toBe('Hello')
    expect(fake.create).toHaveBeenCalledOnce()
  })

  it('uses the new image deployment and preserves source-photo edits with resource or generations URLs', async () => {
    setSettings({ image_provider: 'azure' })
    fake.env.AZURE_OPENAI_DEPLOYMENT = 'gpt-image-2.5-sunburst'
    fake.env.AZURE_OPENAI_DEPLOYMENT_2 = 'gpt-image-2'
    for (const endpoint of ['https://synthetic.services.ai.azure.com/', 'https://synthetic.services.ai.azure.com/openai/v1/images/generations']) {
      fake.env.AZURE_OPENAI_ENDPOINT = endpoint
      await azure.editImage(edit)
      const [url, init] = fake.fetch.mock.calls.at(-1)!
      expect(url).toBe('https://synthetic.services.ai.azure.com/openai/v1/images/edits?api-version=preview')
      expect((init?.body as FormData).get('model')).toBe('gpt-image-2.5-sunburst')
      expect((init?.body as FormData).has('input_fidelity')).toBe(false)
      expect((init?.body as FormData).get('image')).toBeInstanceOf(Blob)
      expect(init?.headers).toEqual({ 'api-key': 'synthetic-azure-secret' })
    }
    await azure.editImage({ ...edit, model: 'historical-deployment' })
    expect((fake.fetch.mock.calls.at(-1)![1]?.body as FormData).get('model')).toBe('historical-deployment')
    expect((fake.fetch.mock.calls.at(-1)![1]?.body as FormData).get('input_fidelity')).toBe('high')
  })

  it('routes edits through the FTL Lab gateway with the subscription header and no api-version', async () => {
    setSettings({ image_provider: 'ftllab' })
    fake.env.FTLLAB_APIM_BASE_URL = 'https://synthetic-gateway.azure-api.net/openai/v1/'
    fake.env.FTLLAB_APIM_KEY = 'synthetic-gateway-secret'
    fake.env.AZURE_OPENAI_DEPLOYMENT = 'azure-only-deployment'
    expect(azure.isAzureImageConfigured()).toBe(true)
    expect(azure.imageDeployments()).toEqual(['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare'])
    await azure.editImage(edit)
    const [url, init] = fake.fetch.mock.calls.at(-1)!
    expect(url).toBe('https://synthetic-gateway.azure-api.net/openai/v1/images/edits')
    expect(init?.headers).toEqual({ 'Ocp-Apim-Subscription-Key': 'synthetic-gateway-secret' })
    expect((init?.body as FormData).get('model')).toBe('gpt-image-2.5-sunburst')
    expect((init?.body as FormData).get('image')).toBeInstanceOf(Blob)

    setSettings({ image_deployments: ' gpt-image-2.5-flare , gpt-image-2.5-sunburst,gpt-image-2.5-flare' })
    expect(azure.imageDeployments()).toEqual(['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'])
    await azure.editImage(edit)
    expect((fake.fetch.mock.calls.at(-1)![1]?.body as FormData).get('model')).toBe('gpt-image-2.5-flare')
    // Flare rejects input_fidelity just like Sunburst (invalid_input_fidelity_model).
    expect((fake.fetch.mock.calls.at(-1)![1]?.body as FormData).has('input_fidelity')).toBe(false)
  })

  it('defaults to the FTL Lab gateway when no route has been chosen', async () => {
    expect(azure.imageProvider()).toBe('ftllab')
    expect(azure.imageEnvNames()).toEqual(['FTLLAB_APIM_KEY', 'FTLLAB_APIM_BASE_URL'])
    await azure.editImage(edit)
    const [url, init] = fake.fetch.mock.calls.at(-1)!
    expect(url).toBe('https://gateway.invalid/openai/v1/images/edits')
    expect(init?.headers).toEqual({ 'Ocp-Apim-Subscription-Key': 'synthetic-gateway-secret' })
  })

  it('treats a missing gateway setting or an unknown provider as unconfigured', () => {
    setSettings({ image_provider: 'ftllab' })
    fake.env.FTLLAB_APIM_KEY = 'synthetic-gateway-secret'
    expect(azure.isAzureImageConfigured()).toBe(false)
    expect(azure.imageEnvNames()).toEqual(['FTLLAB_APIM_KEY', 'FTLLAB_APIM_BASE_URL'])
    fake.env.FTLLAB_APIM_BASE_URL = 'https://synthetic-gateway.azure-api.net/openai/v1'
    expect(azure.isAzureImageConfigured()).toBe(true)
    setSettings({ image_provider: 'apim' })
    expect(azure.imageProvider()).toBeNull()
    expect(azure.isAzureImageConfigured()).toBe(false)
  })

  it.each(['http://synthetic-gateway.azure-api.net/openai/v1', 'https://user:pass@synthetic-gateway.azure-api.net/openai/v1',
    'https://synthetic-gateway.azure-api.net/openai/v1?subscription-key=x'])('rejects unsafe gateway URL %s before sending the key', async (base) => {
    setSettings({ image_provider: 'ftllab' })
    fake.env.FTLLAB_APIM_BASE_URL = base
    fake.env.FTLLAB_APIM_KEY = 'synthetic-gateway-secret'
    await expect(azure.editImage(edit)).rejects.toMatchObject({ status: 400 })
    expect(fake.fetch).not.toHaveBeenCalled()
  })

  it('reports the gateway route-missing 404 once, with its message and the key redacted', async () => {
    setSettings({ image_provider: 'ftllab' })
    fake.env.FTLLAB_APIM_BASE_URL = 'https://synthetic-gateway.azure-api.net/openai/v1'
    fake.env.FTLLAB_APIM_KEY = 'synthetic-gateway-secret'
    fake.fetch.mockResolvedValue(response(404, { statusCode: 404, message: 'Resource not found synthetic-gateway-secret' }))
    await expect(azure.editImage(edit)).rejects.toMatchObject({ status: 404, message: 'Resource not found [REDACTED]' })
    expect(fake.fetch).toHaveBeenCalledOnce()
    expect(fake.writeFile).not.toHaveBeenCalled()
  })

  it.each(['anthropic', 'bedrock'] as const)('disables SDK retries and sets timeouts for %s', async (backend) => {
    fake.backend.mockReturnValue(backend)
    expect(await claude.generateText('Hello')).toBe('Hello')
    expect(fake[backend]).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0, timeout: 120_000 }))
    expect(fake.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      maxRetries: 0, timeout: 120_000, signal: expect.any(AbortSignal),
    }))
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['text', 'structured'])('bounds the complete %s SDK response, even if it ignores abort', async (kind) => {
    fake.create.mockImplementation(never)
    const result = kind === 'text'
      ? claude.generateText('Hello')
      : claude.generateStructured('Hello', { type: 'object' }, z.object({}))
    const rejected = expect(result).rejects.toMatchObject({ name: 'ClaudeError', message: 'Claude request timed out' })
    await vi.advanceTimersByTimeAsync(119_999)
    expect(fake.create.mock.calls[0][1].signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(fake.create.mock.calls[0][1].signal.aborted).toBe(true)
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['text', 'structured'])('does not repay for %s after a response deadline, even if success arrives late', async (kind) => {
    const pending = deferred<unknown>()
    fake.create.mockReturnValueOnce(pending.promise)
    const result = claude.withRetry<unknown>(() => kind === 'text'
      ? claude.generateText('Hello')
      : claude.generateStructured('Hello', { type: 'object' }, z.object({}))).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(120_000)
    pending.resolve(kind === 'text' ? textBody : {
      ...textBody, content: [{ type: 'tool_use', name: 'respond', input: {} }],
    })
    await vi.runAllTimersAsync()
    expect(await result).toMatchObject({
      name: 'ClaudeError', status: 0, outcome: 'unknown', retryable: false,
    })
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(fake.create.mock.calls[0][1].signal.aborted).toBe(true)
    expect(fake.logInfo).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['text', 'structured'])('does not repay for %s when the SDK loses the response', async (kind) => {
    // SDK connection/timeout errors inherit APIError with no HTTP status.
    for (const error of [
      new fake.APIError('Connection error', undefined, new Headers({ 'x-should-retry': 'true' })),
      new fake.APIError('Request timed out'),
      new TypeError('Response body connection lost'),
    ]) {
      fake.create.mockReset().mockRejectedValueOnce(error).mockResolvedValue(textBody)
      const result = claude.withRetry<unknown>(() => kind === 'text'
        ? claude.generateText('Hello')
        : claude.generateStructured('Hello', { type: 'object' }, z.object({}))).catch((error: unknown) => error)
      await vi.runAllTimersAsync()
      expect(await result).toMatchObject({ name: 'ClaudeError', outcome: 'unknown', retryable: false })
      expect(fake.create).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it.each([
    ['empty text', 'text', []],
    ['blank text', 'text', [{ type: 'text', text: '  ' }]],
    ['missing tool', 'structured', textBody.content],
    ['wrong tool', 'structured', [{ type: 'tool_use', name: 'other', input: { text: 'Hello' } }]],
    ['invalid schema', 'structured', [{ type: 'tool_use', name: 'respond', input: { text: 123 } }]],
  ])('does not silently repair paid output: %s', async (_label, kind, content) => {
    fake.create.mockResolvedValue({ ...textBody, content })
    const result = claude.withRetry<unknown>(() => kind === 'text'
      ? claude.generateText('Hello')
      : claude.generateStructured('Hello', { type: 'object' }, z.object({ text: z.string() }))).catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(await result).toMatchObject({ name: 'ClaudeError', status: 0, outcome: 'invalid_output', retryable: false })
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([400, 401, 403])('does not retry HTTP %s', async (status) => {
    fake.create.mockRejectedValue(new fake.APIError('Rejected', status))
    await expect(claude.withRetry(() => claude.generateText('Hello'))).rejects.toMatchObject({
      status, outcome: 'http_rejection', retryable: false,
    })
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([408, 409, 429, 500, 503, 599])('recovers from transient HTTP %s with bounded wrapper retries', async (status) => {
    fake.create.mockRejectedValueOnce(new fake.APIError('Transient', status))
    const result = claude.withRetry(() => claude.generateText('Hello'))
    await vi.advanceTimersByTimeAsync(999)
    expect(fake.create).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('Hello')
    expect(fake.create).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits 10s, 30s, then 60s on Bedrock overload in patient mode before giving up', async () => {
    fake.create.mockRejectedValue(new fake.APIError('Bedrock is unable to process your request.', 503))
    const result = claude.withRetry(() => claude.generateText('Hello'), 3, { patient: true }).catch((error: unknown) => error)
    for (const [wait, calls] of [[10_000, 2], [30_000, 3], [60_000, 4]] as const) {
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(fake.create).toHaveBeenCalledTimes(calls - 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(fake.create).toHaveBeenCalledTimes(calls)
    }
    expect(await result).toMatchObject({ status: 503 })
    expect(fake.create).toHaveBeenCalledTimes(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers when overload clears during a patient wait, and keeps short waits for other errors', async () => {
    fake.create.mockRejectedValueOnce(new fake.APIError('Overloaded', 529)).mockRejectedValueOnce(new fake.APIError('Overloaded', 529))
    const recovered = claude.withRetry(() => claude.generateText('Hello'), 3, { patient: true })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(await recovered).toBe('Hello')
    expect(fake.create).toHaveBeenCalledTimes(3)

    fake.create.mockReset().mockRejectedValueOnce(new fake.APIError('Slow down', 429)).mockResolvedValueOnce(textBody)
    const quick = claude.withRetry(() => claude.generateText('Hello'), 3, { patient: true })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await quick).toBe('Hello')
    expect(fake.create).toHaveBeenCalledTimes(2)
  })

  it('stops a patient wait within a second when the work is cancelled', async () => {
    fake.create.mockRejectedValue(new fake.APIError('Overloaded', 503))
    let cancelled = false
    const result = claude.withRetry(() => claude.generateText('Hello'), 3, { patient: true, check: () => { if (cancelled) throw new Error('Synthetic cancel') } })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(3_000)
    cancelled = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toMatchObject({ message: 'Synthetic cancel' })
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([408, 409, 429, 503])('honors x-should-retry:false over transient HTTP %s', async (status) => {
    fake.create.mockRejectedValue(new fake.APIError('Do not retry', status, new Headers({ 'x-should-retry': 'false' })))
    await expect(claude.withRetry(() => claude.generateText('Hello'))).rejects.toMatchObject({ status, retryable: false })
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors retryable overrides and does not retry untyped errors or missing configuration', async () => {
    class PermanentError extends claude.ClaudeError {
      get retryable() { return false }
    }
    for (const error of [new PermanentError('No', 429), new claude.ClaudeError('Unclassified', 0), new Error('Local'), new claude.ClaudeNotConfiguredError()]) {
      const fn = vi.fn().mockRejectedValue(error)
      const result = claude.withRetry(fn).catch((error: unknown) => error)
      await vi.runAllTimersAsync()
      expect(await result).toBeInstanceOf(claude.ClaudeError)
      expect(fn).toHaveBeenCalledTimes(1)
    }
    fake.create.mockRejectedValue(new TypeError('SDK decoding failed'))
    await expect(claude.withRetry(() => claude.generateText('Hello'))).rejects.toThrow('SDK decoding failed')
    expect(fake.create).toHaveBeenCalledTimes(1)
  })

  it.each([['retry-after', '5'], ['retry-after-ms', '5000'], ['retry-after', 'Thu, 15 Jan 2026 12:00:05 GMT']])(
    'honors %s: %s before retrying', async (header, value) => {
      fake.create.mockRejectedValueOnce(new fake.APIError('Slow down', 429, new Headers({ [header]: value })))
      const result = claude.withRetry(() => claude.generateText('Hello'))
      await vi.advanceTimersByTimeAsync(4_999)
      expect(fake.create).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toBe('Hello')
      expect(fake.create).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it.each(['31', '1e309'])('surfaces excessive Retry-After %s without an early retry', async (value) => {
    fake.create.mockRejectedValue(new fake.APIError('Wait', 429, new Headers({ 'retry-after': value })))
    await expect(claude.withRetry(() => claude.generateText('Hello'))).rejects.toMatchObject({ status: 429 })
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('caps cumulative retry waiting at 30 seconds', async () => {
    fake.create.mockRejectedValue(new fake.APIError('Wait', 429, new Headers({ 'retry-after': '20' })))
    const rejected = expect(claude.withRetry(() => claude.generateText('Hello'))).rejects.toMatchObject({ status: 429 })
    await vi.advanceTimersByTimeAsync(20_000)
    await rejected
    expect(fake.create).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([[0, 1], [-2, 1], [NaN, 1], [1.9, 1], [2, 2], [99, 3], [Infinity, 3]])(
    'clamps %s attempts to %s', async (attempts, expected) => {
      const fn = vi.fn().mockRejectedValue(new claude.ClaudeError('Transient', 503))
      const rejected = expect(claude.withRetry(fn, attempts)).rejects.toThrow('Transient')
      await vi.runAllTimersAsync()
      await rejected
      expect(fn).toHaveBeenCalledTimes(expected)
    },
  )

  it.each(['anthropic', 'bedrock'] as const)('redacts the active %s key before throwing or logging', async (backend) => {
    fake.backend.mockReturnValue(backend)
    const secret = `synthetic-${backend}-secret`
    fake.create.mockRejectedValue(new fake.APIError(`Invalid ${secret}`, 401))
    await expect(claude.generateText('Hello')).rejects.toThrow('Invalid [REDACTED]')
    expect(JSON.stringify(fake.logError.mock.calls)).not.toContain(secret)
    expect(fake.sanitize).toHaveBeenCalledWith(`Invalid ${secret}`, [secret])
  })
})

describe('Azure request bounds and paid edit retries', () => {
  it.each(['edit', 'list'])('disables redirect following for %s without retrying fetch rejection', async (operation) => {
    fake.fetch.mockRejectedValue(new TypeError('fetch failed'))
    const result = operation === 'edit' ? azure.editImage(edit) : azure.listImageModels()
    await expect(result).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false })
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(fake.fetch.mock.calls[0][1]).toMatchObject({
      redirect: 'error',
      // The deployment list exists only on the direct Azure resource.
      headers: operation === 'edit' ? { 'Ocp-Apim-Subscription-Key': 'synthetic-gateway-secret' } : { 'api-key': 'synthetic-azure-secret' },
    })
    expect(fake.mkdir).not.toHaveBeenCalled()
    expect(fake.writeFile).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['readFile', 'cancel'], ['mkdir', 'cancel'], ['writeFile', 'cancel'],
    ['readFile', 'timeout'], ['mkdir', 'timeout'], ['writeFile', 'timeout'],
  ] as const)('bounds deferred %s on %s and fences late completion', async (operation, stop) => {
    const pending = deferred<Buffer>()
    fake[operation].mockReturnValueOnce(pending.promise)
    const controller = new AbortController()
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
    const settled = vi.fn()
    const onWorkSettled = vi.fn((work: Promise<unknown>) => { void work.then(settled) })
    const result = azure.editImage({ ...edit, signal: controller.signal, onWorkSettled })
    expect(onWorkSettled).toHaveBeenCalledOnce()
    const success = vi.fn()
    void result.then(success, () => {})
    const rejected = expect(result).rejects.toMatchObject(stop === 'cancel'
      ? { name: 'AbortError' }
      : { name: 'AzureImageError', code: 'TIMEOUT', retryable: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake[operation]).toHaveBeenCalledTimes(1)
    if (stop === 'cancel') controller.abort(new Error('Synthetic cancellation'))
    else await vi.advanceTimersByTimeAsync(600_001)
    await rejected
    expect(settled).not.toHaveBeenCalled()
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)

    pending.resolve(Buffer.from('synthetic late completion'))
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(fake.fetch).toHaveBeenCalledTimes(operation === 'readFile' ? 0 : 1)
    expect(fake.mkdir).toHaveBeenCalledTimes(operation === 'readFile' ? 0 : 1)
    expect(fake.writeFile).toHaveBeenCalledTimes(operation === 'writeFile' ? 1 : 0)
    expect(success).not.toHaveBeenCalled()
    expect(fake.logInfo).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports successful work settlement once, separately from the public result', async () => {
    const onWorkSettled = vi.fn<(work: Promise<unknown>) => void>()
    const result = azure.editImage({ ...edit, onWorkSettled })
    expect(onWorkSettled).toHaveBeenCalledOnce()
    await expect(result).resolves.toMatchObject({ path: '/synthetic/out/photo-gen.png' })
    await expect(onWorkSettled.mock.calls[0][0]).resolves.toBeUndefined()
    expect(fake.writeFile).toHaveBeenCalledOnce()
  })

  it('does not report work settled after one parallel write fails while another is pending', async () => {
    const pending = deferred<void>()
    fake.fetch.mockResolvedValueOnce(response(200, { data: [{ b64_json: 'YQ==' }, { b64_json: 'Yg==' }] }))
    fake.writeFile.mockRejectedValueOnce(new Error('Synthetic first write failure')).mockReturnValueOnce(pending.promise)
    const settled = vi.fn()
    const onWorkSettled = vi.fn((work: Promise<unknown>) => { void work.then(settled) })
    const controller = new AbortController()
    const result = azure.editImage({ ...edit, n: 2, signal: controller.signal, onWorkSettled })
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.writeFile).toHaveBeenCalledTimes(2)
    expect(settled).not.toHaveBeenCalled()
    controller.abort()
    await rejected
    expect(settled).not.toHaveBeenCalled()
    pending.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(fake.fetch).toHaveBeenCalledOnce()
    expect(fake.logInfo).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels safely if a work-settlement observer throws', async () => {
    const pending = deferred<Buffer>()
    fake.readFile.mockReturnValueOnce(pending.promise)
    await expect(azure.editImage({ ...edit, onWorkSettled: () => { throw new Error('Synthetic observer failure') } }))
      .rejects.toThrow('Synthetic observer failure')
    pending.resolve(Buffer.from('late synthetic input'))
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.fetch).not.toHaveBeenCalled()
    expect(fake.mkdir).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['readFile', 'mkdir'] as const)('checks the deadline after %s even before the timer callback runs', async (operation) => {
    const pending = deferred<Buffer>()
    fake[operation].mockReturnValueOnce(pending.promise)
    const rejected = expect(azure.editImage(edit)).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(Date.now() + 600_001)
    pending.resolve(Buffer.from('synthetic late completion'))
    await rejected
    expect(fake.fetch).toHaveBeenCalledTimes(operation === 'readFile' ? 0 : 1)
    expect(fake.writeFile).not.toHaveBeenCalled()
    expect(fake.logInfo).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['headers', 'body'])('times out hanging %s at ten minutes without retrying', async (phase) => {
    if (phase === 'headers') fake.fetch.mockImplementation(never)
    else fake.fetch.mockResolvedValue(hangingBody())
    const rejected = expect(azure.editImage({ ...edit, n: 8, quality: 'high' })).rejects.toMatchObject({
      name: 'AzureImageError', code: 'TIMEOUT', retryable: false,
    })
    await vi.advanceTimersByTimeAsync(599_999)
    const signal = fake.fetch.mock.calls[0][1]!.signal!
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(signal.aborted).toBe(true)
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(fake.writeFile).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['headers', 'body'])('distinguishes caller cancellation during %s from timeout', async (phase) => {
    const controller = new AbortController()
    if (phase === 'headers') fake.fetch.mockImplementation(never)
    else fake.fetch.mockResolvedValue(hangingBody())
    const result = azure.editImage({ ...edit, signal: controller.signal })
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort(new Error('Custom cancellation reason'))
    await rejected
    expect(fake.fetch.mock.calls[0][1]!.signal!.aborted).toBe(true)
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not access FS or API for a pre-cancelled edit', async () => {
    await expect(azure.editImage({ ...edit, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fake.fetch).not.toHaveBeenCalled()
    expect(fake.readFile).not.toHaveBeenCalled()
  })

  it.each([400, 401, 403])('does not retry HTTP %s', async (status) => {
    fake.fetch.mockImplementation(async () => response(status, { error: { message: 'Rejected' } }))
    await expect(azure.editImage(edit)).rejects.toMatchObject({ status })
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([['retry-after', '20'], ['retry-after-ms', '20000'], ['retry-after', 'Thu, 15 Jan 2026 12:00:20 GMT']])(
    'honors %s: %s', async (header, value) => {
      fake.fetch.mockResolvedValueOnce(response(429, {}, { [header]: value }))
      const result = azure.editImage(edit)
      await vi.advanceTimersByTimeAsync(19_999)
      expect(fake.fetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toMatchObject({ path: '/synthetic/out/photo-gen.png' })
      expect(fake.fetch).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it.each(['61', '1e309'])('surfaces excessive Retry-After %s without an early retry', async (value) => {
    fake.fetch.mockResolvedValue(response(429, {}, { 'retry-after': value }))
    await expect(azure.editImage(edit)).rejects.toMatchObject({ status: 429 })
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('caps cumulative retry waiting at 60 seconds', async () => {
    fake.fetch.mockImplementation(async () => response(429, {}, { 'retry-after': '40' }))
    const rejected = expect(azure.editImage(edit)).rejects.toMatchObject({ status: 429 })
    await vi.advanceTimersByTimeAsync(40_000)
    await rejected
    expect(fake.fetch).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('includes earlier attempts and backoff in the ten-minute edit deadline', async () => {
    fake.fetch.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(hangingBody())
    const rejected = expect(azure.editImage(edit)).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(600_000)
    await rejected
    expect(fake.fetch).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels backoff without issuing another request', async () => {
    const controller = new AbortController()
    fake.fetch.mockResolvedValueOnce(response(429))
    const rejected = expect(azure.editImage({ ...edit, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort('Stop')
    await rejected
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([[0, 1], [-2, 1], [NaN, 1], [1.9, 1], [2, 2], [99, 3], [Infinity, 3]])(
    'clamps %s attempts to %s', async (maxAttempts, expected) => {
      fake.fetch.mockImplementation(async () => response(503))
      const rejected = expect(azure.editImage({ ...edit, maxAttempts })).rejects.toMatchObject({ status: 503 })
      await vi.runAllTimersAsync()
      await rejected
      expect(fake.fetch).toHaveBeenCalledTimes(expected)
    },
  )

  it.each(['headers', 'body'])('does not retry uncertain transport failures during %s', async (phase) => {
    const error = new TypeError('Connection lost: synthetic-gateway-secret')
    if (phase === 'headers') fake.fetch.mockRejectedValue(error)
    else {
      const res = response(200)
      vi.spyOn(res, 'text').mockRejectedValue(error)
      fake.fetch.mockResolvedValue(res)
    }
    await expect(azure.editImage(edit)).rejects.toMatchObject({
      code: 'OUTCOME_UNKNOWN', retryable: false,
      message: 'Azure request failed; outcome unknown: Connection lost: [REDACTED]',
    })
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['mkdir', 'writeFile'] as const)('does not pay for another edit when %s fails', async (operation) => {
    fake[operation].mockRejectedValue(new Error('Synthetic disk failure'))
    await expect(azure.editImage(edit)).rejects.toThrow('Synthetic disk failure')
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['not json', 'null', '{}', '{"data":{}}', '{"data":[null]}'])('does not retry malformed success: %s', async (raw) => {
    fake.fetch.mockResolvedValue(new Response(raw))
    await expect(azure.editImage(edit)).rejects.toThrow()
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(fake.writeFile).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('redacts API error messages and codes before logging or throwing', async () => {
    fake.fetch.mockResolvedValue(response(401, { error: {
      message: 'Invalid synthetic-gateway-secret', code: 'synthetic-gateway-secret',
    } }))
    await expect(azure.editImage(edit)).rejects.toMatchObject({ message: 'Invalid [REDACTED]', code: '[REDACTED]' })
    expect(JSON.stringify(fake.logError.mock.calls)).not.toContain('synthetic-gateway-secret')
  })

  it('redacts raw errors before truncation can expose partial credentials', async () => {
    fake.fetch.mockResolvedValue(new Response(`${'x'.repeat(295)}synthetic-gateway-secret`, { status: 401 }))
    await expect(azure.editImage(edit)).rejects.toThrow(`${'x'.repeat(295)}[REDA`)
    expect(JSON.stringify(fake.logError.mock.calls)).not.toContain('synth')
    expect(fake.fetch).toHaveBeenCalledTimes(1)
  })

  it.each(['headers', 'body'])('bounds deployment listing %s at 30 seconds', async (phase) => {
    if (phase === 'headers') fake.fetch.mockImplementation(never)
    else fake.fetch.mockResolvedValue(hangingBody())
    const rejected = expect(azure.listImageModels()).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(30_000)
    await rejected
    expect(fake.fetch).toHaveBeenCalledTimes(1)
    expect(fake.fetch.mock.calls[0][1]!.signal!.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('lists deployments and cleans up the deadline on success', async () => {
    fake.fetch.mockResolvedValue(response(200, { data: [
      { id: 'z', model: 'gpt-image-2' }, { id: 'chat', model: 'gpt-5' }, { id: 'a-image' },
    ] }))
    expect(await azure.listImageModels()).toEqual([
      { deployment: 'a-image', model: 'a-image' }, { deployment: 'z', model: 'gpt-image-2' },
    ])
    expect(vi.getTimerCount()).toBe(0)
  })
})
