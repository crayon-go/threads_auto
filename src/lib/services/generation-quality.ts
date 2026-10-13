import { getDb } from '@/lib/db'

/** Observed counts, not inferred content-quality scores or made-up acceptance rates. */
export function generationQuality(range: { from?: string | null; to?: string | null } = {}) {
  const bind = { from: range.from ?? null, to: range.to ?? null }
  const within = (column: string) => `(@from IS NULL OR julianday(${column})>=julianday(@from)) AND (@to IS NULL OR julianday(${column})<julianday(@to))`
  const choices = getDb().prepare(`SELECT COUNT(DISTINCT post_id) AS chosen FROM style_choices WHERE outcome='chosen' AND ${within('at')}`).get(bind) as { chosen: number }
  const repeated = getDb().prepare(`SELECT post_id,COUNT(*) AS calls FROM ai_calls WHERE post_id IS NOT NULL
    AND task IN ('write_post','write_post_styles') AND status='success' AND ${within('started_at')}
    GROUP BY post_id HAVING COUNT(*)>1 ORDER BY calls DESC,post_id DESC`).all(bind) as { post_id: number; calls: number }[]
  const feedback = getDb().prepare(`SELECT kind,COUNT(*) AS count FROM post_feedback WHERE ${within('updated_at')} GROUP BY kind`).all(bind) as { kind: string; count: number }[]
  const styles = getDb().prepare(`SELECT s.name,COUNT(DISTINCT c.post_id) AS count FROM style_choices c JOIN writing_styles s ON s.id=c.style_id
    WHERE c.outcome='chosen' AND ${within('c.at')} GROUP BY s.id ORDER BY count DESC,s.name LIMIT 5`).all(bind) as { name: string; count: number }[]
  const chosenTopics = getDb().prepare(`SELECT point,MAX(at) AS at FROM style_choices WHERE outcome='chosen' AND COALESCE(point,'')<>''
    AND ${within('at')} GROUP BY point ORDER BY julianday(MAX(at)) DESC LIMIT 5`).all(bind) as { point: string; at: string }[]
  const discarded = getDb().prepare(`SELECT point,created_at FROM discarded_topics WHERE ${within('created_at')}
    ORDER BY julianday(created_at) DESC,id DESC LIMIT 5`).all(bind) as { point: string; created_at: string }[]
  const failures = getDb().prepare(`SELECT id,last_error FROM candidate_batches WHERE last_error IS NOT NULL
    AND ${within('created_at')} ORDER BY id DESC LIMIT 5`).all(bind) as { id: number; last_error: string }[]
  return { chosen: choices.chosen, repeatedPosts: repeated.length, extraWrites: repeated.reduce((sum, row) => sum + row.calls - 1, 0), feedback, styles, chosenTopics, discarded, failures }
}
