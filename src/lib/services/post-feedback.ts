import { getDb } from '@/lib/db'
import { sqlTime } from '@/lib/time'
import { getPost } from './queue'
import { FEEDBACK_LABELS, type FeedbackKind } from '@/lib/feedback'
export { FEEDBACK_LABELS, type FeedbackKind } from '@/lib/feedback'

export type FeedbackView = { topicLiked: boolean; expression: FeedbackKind | null; note: string }
const FEEDBACK_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"

export function savePostFeedback(postId: number, revision: number, kind: FeedbackKind, note = ''): { ok: boolean; message: string } {
  if (!Object.hasOwn(FEEDBACK_LABELS, kind) || typeof note !== 'string' || note.length > 300) return { ok: false, message: '피드백을 확인하세요. 메모는 300자까지입니다.' }
  return getDb().transaction(() => {
    const post = getPost(postId)
    if (!post || post.type !== 'post' || !post.text || post.content_revision !== revision) return { ok: false, message: '글이 변경됐습니다. 최신 내용을 보고 피드백해 주세요.' }
    getDb().prepare(`INSERT INTO post_feedback(post_id,content_revision,scope,kind,note,original_text,original_point,updated_at)
      VALUES (?,?,?,?,?,?,?,${FEEDBACK_NOW}) ON CONFLICT(post_id,content_revision,scope) DO UPDATE SET
      kind=excluded.kind,note=excluded.note,revision=post_feedback.revision+1,updated_at=excluded.updated_at`)
      .run(postId, revision, kind === 'topic_like' ? 'topic' : 'expression', kind, note.trim() || null, post.text, post.point)
    return { ok: true, message: kind === 'topic_like' ? '소재 선호를 기록했습니다. 주제 범위를 제한하는 목록으로 사용하지 않습니다.' : '표현 피드백을 기록했습니다. 소재 금지가 아닌 글쓰기 방식에 반영합니다.' }
  }).immediate()
}

export function feedbackForPosts(ids: number[]): Map<number, FeedbackView> {
  const out = new Map<number, FeedbackView>()
  if (!ids.length) return out
  const rows = getDb().prepare(`SELECT post_id,scope,kind,note FROM post_feedback WHERE post_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
    .all(...ids) as { post_id: number; scope: string; kind: FeedbackKind; note: string | null }[]
  for (const row of rows) {
    const value = out.get(row.post_id) ?? { topicLiked: false, expression: null, note: '' }
    if (row.scope === 'topic') value.topicLiked = true
    else { value.expression = row.kind; value.note = row.note ?? '' }
    out.set(row.post_id, value)
  }
  return out
}

/** Feedback about expression never becomes an excluded subject or persona fact. */
export function writingFeedback(): string[] {
  const rows = activeWritingFeedback()
  return [...new Set(rows.map(row => `${FEEDBACK_LABELS[row.kind] ?? '표현 개선'}${row.note ? `: ${row.note}` : ''}`))]
}

export function activeWritingFeedback(): { id: number; kind: FeedbackKind; note: string | null }[] {
  return getDb().prepare(`SELECT id,kind,note FROM post_feedback WHERE scope='expression'
    ORDER BY ${sqlTime('updated_at')} DESC,id DESC LIMIT 12`).all() as { id: number; kind: FeedbackKind; note: string | null }[]
}

export type FeedbackEntry = { id: number; post_id: number; content_revision: number; scope: 'topic' | 'expression';
  kind: FeedbackKind; note: string | null; original_text: string; original_point: string | null; revision: number;
  created_at: string; updated_at: string; existing_post_id: number | null; current_revision: number | null; active: boolean }

export function listFeedback(opts: { scope?: 'all' | 'topic' | 'expression'; q?: string; postId?: number; page?: number } = {}) {
  const bind = { scope: opts.scope ?? 'all', q: `%${(opts.q ?? '').slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`, post: opts.postId ?? null }
  const where = `(@scope='all' OR f.scope=@scope) AND (@post IS NULL OR f.post_id=@post)
    AND (COALESCE(f.note,'') LIKE @q ESCAPE '\\' OR f.original_text LIKE @q ESCAPE '\\' OR COALESCE(f.original_point,'') LIKE @q ESCAPE '\\')`
  const total = (getDb().prepare(`SELECT COUNT(*) AS n FROM post_feedback f WHERE ${where}`).get(bind) as { n: number }).n
  const pages = Math.max(1, Math.ceil(total / 20))
  const page = Math.max(1, Math.min(pages, Number.isSafeInteger(opts.page) ? opts.page! : 1))
  const active = new Set(activeWritingFeedback().map(row => row.id))
  const rows = getDb().prepare(`SELECT f.*,p.id AS existing_post_id,p.content_revision AS current_revision
    FROM post_feedback f LEFT JOIN posts p ON p.id=f.post_id WHERE ${where}
    ORDER BY julianday(f.updated_at) DESC,f.id DESC LIMIT 20 OFFSET @offset`)
    .all({ ...bind, offset: (page - 1) * 20 }) as Omit<FeedbackEntry, 'active'>[]
  return { rows: rows.map(row => ({ ...row, active: row.scope === 'expression' && active.has(row.id) })), total, pages, page }
}

export function updateFeedback(id: number, revision: number, kind: FeedbackKind, note: string): { ok: boolean; message: string; revision?: number } {
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(revision) || revision < 0 ||
      !Object.hasOwn(FEEDBACK_LABELS, kind) || typeof note !== 'string' || note.length > 300) return { ok: false, message: '피드백 입력을 확인하세요. 메모는 300자까지입니다.' }
  return getDb().transaction(() => {
    const row = getDb().prepare('SELECT scope,revision FROM post_feedback WHERE id=?').get(id) as { scope: string; revision: number } | undefined
    if (!row) return { ok: false, message: '이미 삭제된 피드백입니다. 목록을 확인하세요.' }
    if (row.revision !== revision) return { ok: false, message: '다른 곳에서 피드백이 변경됐습니다. 입력을 보관한 뒤 최신 내용을 확인하세요.' }
    if (row.scope !== (kind === 'topic_like' ? 'topic' : 'expression')) return { ok: false, message: '소재 선호와 표현 피드백의 범위는 바꿀 수 없습니다.' }
    getDb().prepare(`UPDATE post_feedback SET kind=?,note=?,revision=revision+1,updated_at=${FEEDBACK_NOW} WHERE id=? AND revision=?`)
      .run(kind, note.trim() || null, id, revision)
    return { ok: true, message: '피드백을 수정했습니다. 다음 글쓰기부터 최신 내용을 참고합니다.', revision: revision + 1 }
  }).immediate()
}

export function deleteFeedback(id: number, revision: number): { ok: boolean; message: string } {
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(revision) || revision < 0) return { ok: false, message: '삭제할 피드백을 확인하세요.' }
  return getDb().transaction(() => {
    const row = getDb().prepare('SELECT revision,scope FROM post_feedback WHERE id=?').get(id) as { revision: number; scope: string } | undefined
    if (!row) return { ok: true, message: '이미 삭제된 피드백입니다.' }
    if (row.revision !== revision) return { ok: false, message: '피드백이 변경됐습니다. 최신 내용을 확인한 뒤 삭제하세요.' }
    getDb().prepare('DELETE FROM post_feedback WHERE id=? AND revision=?').run(id, revision)
    return { ok: true, message: row.scope === 'topic' ? '소재 좋아요를 취소했습니다.' : '피드백을 삭제했습니다. 이 기록은 다음 글쓰기에 반영하지 않습니다.' }
  }).immediate()
}

export function preserveTopicAfterStyleDeletion(postId: number, point: string | null): boolean {
  return Boolean(getDb().prepare('SELECT 1 FROM post_feedback WHERE post_id=? OR (? IS NOT NULL AND original_point=?) LIMIT 1').get(postId, point, point))
}
