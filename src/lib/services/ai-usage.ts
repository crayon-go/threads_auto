import { AsyncLocalStorage } from 'node:async_hooks'
import { getDb } from '@/lib/db'
import { logWarn } from '@/lib/activity-log'

type AiContext = { batchId?: number | null; postId?: number | null }
declare global { var __threadsAutoAiContext: AsyncLocalStorage<AiContext> | undefined }
const context = globalThis.__threadsAutoAiContext ??= new AsyncLocalStorage<AiContext>()

export function withAiContext<T>(scope: AiContext, run: () => T): T {
  return context.run({ ...context.getStore(), ...scope }, run)
}

type Call = { id: number; started: number } | null
function warn() { try { logWarn('claude', 'AI 호출 이력 저장을 완료하지 못했습니다.') } catch { /* Telemetry must not fail paid work. */ } }

export function startAiCall(model: string, task: string): Call {
  try {
    const scope = context.getStore()
    const started = Date.now()
    const id = Number(getDb().prepare('INSERT INTO ai_calls(batch_id,post_id,task,model,started_at) VALUES (?,?,?,?,?)')
      .run(scope?.batchId ?? null, scope?.postId ?? null, task, model, new Date(started).toISOString()).lastInsertRowid)
    return { id, started }
  } catch { warn(); return null }
}

export function recordAiResponse(call: Call, response: { model?: string; usage: {
  input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null
} }): void {
  if (!call) return
  const value = (n: number | null | undefined) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
  try {
    getDb().prepare(`UPDATE ai_calls SET status='received',response_model=?,input_tokens=?,output_tokens=?,cache_read_tokens=?,cache_write_tokens=? WHERE id=?`)
      .run(response.model ?? null, value(response.usage.input_tokens), value(response.usage.output_tokens),
        value(response.usage.cache_read_input_tokens), value(response.usage.cache_creation_input_tokens), call.id)
  } catch { warn() }
}

export function finishAiCall(call: Call, status: string, error?: string): void {
  if (!call) return
  try {
    getDb().prepare('UPDATE ai_calls SET status=?,finished_at=?,duration_ms=?,error=? WHERE id=?')
      .run(status, new Date().toISOString(), Math.max(0, Date.now() - call.started), error?.slice(0, 800) ?? null, call.id)
  } catch { warn() }
}

export type AiCallView = { id: number; task: string; model: string | null; status: string; durationMs: number | null;
  input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; error: string | null }
export type BatchUsage = { calls: number; failed: number; durationMs: number; input: number; output: number;
  cacheRead: number; cacheWrite: number; unrecorded: number; details: AiCallView[] }

export function batchUsage(batchId: number): BatchUsage {
  const rows = getDb().prepare(`SELECT id,task,response_model AS model,status,duration_ms AS durationMs,
    input_tokens AS input,output_tokens AS output,cache_read_tokens AS cacheRead,cache_write_tokens AS cacheWrite,error
    FROM ai_calls WHERE batch_id=? ORDER BY id`).all(batchId) as AiCallView[]
  return { calls: rows.length, failed: rows.filter(row => !['running','received','success'].includes(row.status)).length,
    durationMs: rows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0), input: rows.reduce((sum, row) => sum + (row.input ?? 0), 0),
    output: rows.reduce((sum, row) => sum + (row.output ?? 0), 0), cacheRead: rows.reduce((sum, row) => sum + (row.cacheRead ?? 0), 0),
    cacheWrite: rows.reduce((sum, row) => sum + (row.cacheWrite ?? 0), 0),
    unrecorded: rows.filter(row => row.input === null || row.output === null).length, details: rows.slice(-30) }
}
