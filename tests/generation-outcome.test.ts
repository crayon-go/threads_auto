import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateNewPost, regeneratePost } from '../src/lib/services/content-generator'
import { generateDueSlots } from '../src/lib/scheduler/jobs'
import { getPost } from '@/lib/services/queue'
import { setSetting } from '@/lib/settings'
import { db } from './setup'

const fake = vi.hoisted(() => {
  class APIError extends Error {
    constructor(message: string, readonly status?: number, readonly headers = new Headers()) {
      super(message)
    }
  }
  return { APIError, create: vi.fn(), logWarn: vi.fn() }
})

// Exercise the real client retry policy and generator through the scheduler, with synthetic IO only.
vi.mock('@/lib/clients/claude', () => import('../src/lib/clients/claude'))
vi.mock('@/lib/services/content-generator', () => import('../src/lib/services/content-generator'))
vi.mock('@anthropic-ai/sdk', () => ({ default: class {
  static APIError = fake.APIError
  messages = { create: fake.create }
} }))
vi.mock('@anthropic-ai/bedrock-sdk', () => ({ default: class {} }))
vi.mock('@/lib/env', () => ({
  claudeBackend: () => 'anthropic',
  optionalEnv: () => undefined,
  requireEnv: () => 'synthetic-key',
  isMockMode: () => false,
}))
vi.mock('@/lib/redact', () => ({ sanitizeText: (value: string) => value }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: fake.logWarn, logError: vi.fn() }))
vi.mock('@/lib/services/media-manager', () => ({ listUsableAssets: () => [] }))

const response = {
  content: [{ type: 'tool_use', name: 'write_post', input: {
    point: 'Synthetic point', text: 'Synthetic generated text', topic_tag: 'test', alt_texts: [],
    needs_review: false, review_reason: '',
  } }],
  usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn',
}

function slot() {
  return Number(db.prepare(`INSERT INTO posts (type, status, text, scheduled_at)
    VALUES ('post', 'draft', '', ?)`).run(new Date().toISOString()).lastInsertRowid)
}

beforeEach(() => {
  fake.create.mockReset().mockResolvedValue(response)
  setSetting('last_planned_date', '2026-01-15')
  setSetting('media_post_ratio', 0)
})

describe('held Claude generation outcomes', () => {
  it.each(['body deadline', 'SDK network', 'body error', 'invalid output', 'schema-invalid output'])('does not repay after %s across two scheduler ticks', async (failure) => {
    const id = slot()
    if (failure === 'body deadline') fake.create.mockImplementationOnce(() => new Promise(() => {}))
    if (failure === 'SDK network') fake.create.mockRejectedValueOnce(new fake.APIError('Response lost'))
    if (failure === 'body error') fake.create.mockRejectedValueOnce(new TypeError('Response body connection lost'))
    if (failure === 'invalid output') fake.create.mockResolvedValueOnce({ ...response, content: [] })
    if (failure === 'schema-invalid output') fake.create.mockResolvedValueOnce({
      ...response, content: [{ type: 'tool_use', name: 'write_post', input: { text: 123 } }],
    })
    const first = generateDueSlots()
    await vi.advanceTimersByTimeAsync(failure === 'body deadline' ? 120_000 : 0)
    await first
    const held = getPost(id)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await generateDueSlots()
    expect(fake.create).toHaveBeenCalledTimes(1)
    expect(held).toMatchObject({
      status: 'pending', text: '', generation_token: null, generation_started_at: null,
      publication_uncertain: 0, attempt_count: 0,
      error: expect.stringContaining(failure.includes('output') ? 'invalid_output' : 'unknown'),
    })
    expect(getPost(id)).toEqual(held)
    expect(fake.logWarn.mock.calls.some((call) => String(call[1]).includes('다음 주기에 다시'))).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['unknown', 'invalid_output'])('retains a manual %s row and returns its inspection id', async (outcome) => {
    if (outcome === 'unknown') fake.create.mockRejectedValueOnce(new fake.APIError('Response lost'))
    else fake.create.mockResolvedValueOnce({ ...response, content: [] })
    const result = await generateNewPost()
    expect(result).toMatchObject({ ok: false, outcome, postId: expect.any(Number) })
    if (result.ok || result.postId === undefined) throw new Error('Expected retained failed generation')
    expect(getPost(result.postId)).toMatchObject({
      status: 'pending', text: '', generation_token: null, generation_started_at: null, publication_uncertain: 0,
    })
    expect(fake.create).toHaveBeenCalledTimes(1)
  })

  it.each(['', 'Existing text'])('holds failed regeneration without losing existing content: %s', async (text) => {
    const id = slot()
    db.prepare('UPDATE posts SET text=? WHERE id=?').run(text, id)
    fake.create.mockRejectedValueOnce(new fake.APIError('Response lost'))
    expect(await regeneratePost(id)).toMatchObject({ ok: false, outcome: 'unknown', postId: id })
    expect(getPost(id)).toMatchObject({ status: 'pending', text, generation_token: null, generation_started_at: null })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await generateDueSlots()
    expect(fake.create).toHaveBeenCalledTimes(1)
  })

  it('retains the intended next-tick retry after explicit HTTP 429 exhausts wrapper retries', async () => {
    const id = slot()
    for (let i = 0; i < 3; i++) fake.create.mockRejectedValueOnce(new fake.APIError('Rejected', 429))
    const first = generateDueSlots()
    await vi.advanceTimersByTimeAsync(3_000)
    await first
    expect(fake.create).toHaveBeenCalledTimes(3)
    expect(getPost(id)).toMatchObject({ status: 'draft', text: '', attempt_count: 1, generation_token: null })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await generateDueSlots()
    expect(fake.create).toHaveBeenCalledTimes(4)
    expect(getPost(id)).toMatchObject({ status: 'pending', text: 'Synthetic generated text', attempt_count: 0 })
    expect(vi.getTimerCount()).toBe(0)
  })
})
