import { getDb } from '@/lib/db'
import { sqlTime } from '@/lib/time'
import { batchUsage } from './ai-usage'

export const HISTORY_STATES = { all: '전체', running: '진행·미완료', completed: '완료', partial: '일부 실패', failed: '실패', cancelled: '취소' } as const
export type HistoryState = Exclude<keyof typeof HISTORY_STATES, 'all'>
export type HistoryFilters = { status?: keyof typeof HISTORY_STATES; from?: string | null; to?: string | null; page?: number }
const batchRows = `WITH batches AS (SELECT *,${sqlTime('created_at')} AS created_time,
  CASE WHEN finished_at IS NULL THEN 'running'
    WHEN cancel_requested_at IS NOT NULL OR cancelled_count>0 OR stage='cancelled' THEN 'cancelled'
    WHEN failed>0 AND made>0 THEN 'partial' WHEN failed>0 OR stage='failed' THEN 'failed'
    ELSE 'completed' END AS history_state FROM candidate_batches)`
const where = `(@status='all' OR b.history_state=@status) AND (@from IS NULL OR b.created_time>=julianday(@from))
  AND (@to IS NULL OR b.created_time<julianday(@to))`

export type GenerationHistoryRow = { id: number; requested: number; made: number; failed: number; cancelled_count: number;
  stage: string; history_state: HistoryState; created_at: string; finished_at: string | null; last_error: string | null;
  calls: number; failedCalls: number; apiMs: number; knownPosts: number; remainingPosts: number }

export function listGenerationHistory(filters: HistoryFilters = {}) {
  const bind = { status: filters.status ?? 'all', from: filters.from ?? null, to: filters.to ?? null }
  const total = (getDb().prepare(`${batchRows} SELECT COUNT(*) AS n FROM batches b WHERE ${where}`).get(bind) as { n: number }).n
  const pages = Math.max(1, Math.ceil(total / 20))
  const page = Math.max(1, Math.min(pages, Number.isSafeInteger(filters.page) ? filters.page! : 1))
  const rows = getDb().prepare(`${batchRows} SELECT b.*,
    COALESCE(a.calls,0) AS calls,COALESCE(a.failed,0) AS failedCalls,COALESCE(a.duration,0) AS apiMs,
    (SELECT COUNT(*) FROM candidate_batch_posts m WHERE m.batch_id=b.id) AS knownPosts,
    (SELECT COUNT(*) FROM candidate_batch_posts m JOIN posts p ON p.id=m.post_id WHERE m.batch_id=b.id) AS remainingPosts
    FROM batches b LEFT JOIN (SELECT batch_id,COUNT(*) AS calls,
      SUM(status NOT IN ('running','received','success')) AS failed,SUM(duration_ms) AS duration FROM ai_calls GROUP BY batch_id) a ON a.batch_id=b.id
    WHERE ${where} ORDER BY b.created_time DESC,b.id DESC LIMIT 20 OFFSET @offset`)
    .all({ ...bind, offset: (page - 1) * 20 }) as GenerationHistoryRow[]
  return { rows, total, page, pages }
}

export function generationHistoryDetail(id: number, callPage = 1) {
  const batch = getDb().prepare(`${batchRows} SELECT * FROM batches WHERE id=?`).get(id) as
    Omit<GenerationHistoryRow, 'calls' | 'failedCalls' | 'apiMs' | 'knownPosts' | 'remainingPosts'> | undefined
  if (!batch) return null
  const links = getDb().prepare(`SELECT m.post_id AS id,m.topic_id AS topicId,p.status,p.text,p.point,p.permalink
    FROM candidate_batch_posts m LEFT JOIN posts p ON p.id=m.post_id WHERE m.batch_id=? ORDER BY m.topic_id,m.post_id`)
    .all(id) as { id: number; topicId: number; status: string | null; text: string | null; point: string | null; permalink: string | null }[]
  const usage = batchUsage(id)
  const pages = Math.max(1, Math.ceil(usage.calls / 25))
  const page = Math.max(1, Math.min(pages, Number.isSafeInteger(callPage) ? callPage : 1))
  const calls = getDb().prepare(`SELECT a.id,a.post_id,a.task,a.response_model,a.status,a.started_at,a.finished_at,a.duration_ms,
    a.input_tokens,a.output_tokens,a.cache_read_tokens,a.cache_write_tokens,a.error,p.id AS existing_post_id
    FROM ai_calls a LEFT JOIN posts p ON p.id=a.post_id WHERE a.batch_id=? ORDER BY a.id LIMIT 25 OFFSET ?`)
    .all(id, (page - 1) * 25) as { id: number; post_id: number | null; existing_post_id: number | null; task: string;
      response_model: string | null; status: string; started_at: string; finished_at: string | null; duration_ms: number | null;
      input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; error: string | null }[]
  return { batch, links, usage, calls, page, pages }
}
