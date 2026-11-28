import { getDb } from '@/lib/db'
import type { MediaType, PostStatus, PostType, QueueKind } from '@/lib/status'
import { sqlTime } from '@/lib/time'

export type PostRow = {
  id: number
  type: PostType
  status: PostStatus
  text: string
  media_type: MediaType
  topic_tag: string | null
  link_attachment: string | null
  reply_to_threads_id: string | null
  parent_post_id: number | null
  threads_container_id: string | null
  threads_media_id: string | null
  permalink: string | null
  threads_removed_at: string | null
  scheduled_at: string | null
  published_at: string | null
  attempt_count: number
  error: string | null
  /** 글의 결 — content-generator 의 ANGLES 키. 사람이 직접 쓴 글은 null */
  angle: string | null
  /** 말투 — voice.ts 의 VOICES 키. 사람이 직접 쓴 글은 null */
  voice: string | null
  /**
   * 모델이 본문을 쓰기 전에 스스로 적은 "이 글의 한 줄".
   * 승인 화면에서 이것만 읽어도 무슨 말을 하려는 글인지 판단할 수 있다 —
   * 한 줄이 시시하면 본문도 시시하다.
   */
  point: string | null
  /** 'ai' | 'mock' | null(사람이 직접 씀). 목업 글이 실수로 게시되지 않게 UI 가 본다 */
  generated_by: string | null
  /** 거절할 때 사람이 적은 사유 (선택). 다음 생성 프롬프트에 들어간다 */
  reject_reason: string | null
  content_revision: number
  generation_token: string | null
  generation_started_at: string | null
  /** 게시 대기열 — '바로 게시' 요청. 서버가 뒤에서 하나씩 올린다 */
  publish_requested_at: string | null
  publish_request_revision: number | null
  publish_error: string | null
  publish_started_at: string | null
  /** 1 이면 스케줄러가 넣은 자동 게시 (게시 가능 시간 밖에서는 기다린다) */
  publish_request_auto?: number
  /** 후보 묶음 — 여러 개 만들어 하나를 고르는 중이다 */
  candidate_batch: number | null
  candidate_ready?: number
  /** 같은 주제를 스타일만 바꿔 쓴 글 묶음 (첫 글의 id) */
  topic_group: number | null
  style_id: number | null
  container_fingerprint: string | null
  publication_uncertain: number
  content_checked_at: string | null
  publish_checked_at: string | null
  publish_dispatched_at: string | null
  /** 'crew' 면 승무원 시절 소재로 쓰게 한 글 */
  theme?: string | null
  /** 'coupang' 이면 쿠팡파트너스 상품글 (본글) */
  kind?: string | null
  /** 일반글 예약 자리의 표시 JSON 배열 — photo·crew·question (planner.ts SLOT_FLAGS). 예전 자리는 NULL */
  slot_plan?: string | null
  created_at: string
  updated_at: string
}

export type PostMediaRow = {
  id: number
  post_id: number
  kind: 'image' | 'video'
  local_path: string
  generated_path: string | null
  asset_id: number | null
  variant_id: number | null
  source_sha256: string | null
  media_sha256: string | null
  r2_key: string | null
  r2_url: string | null
  alt_text: string | null
  position: number
}

const QUEUE_SQL: Record<QueueKind, string> = { post: "type<>'reply'", reply: "type='reply'" }
/** Same membership as inQueue; filter before reading, never truncate a topic's styles. */
export const IN_QUEUE_SQL = "(status IN ('pending','draft') OR publish_requested_at IS NOT NULL OR status='publishing')"

export function listQueuePosts(kind: QueueKind): PostRow[] {
  return getDb().prepare(`SELECT * FROM posts WHERE ${QUEUE_SQL[kind]} AND ${IN_QUEUE_SQL}
    ORDER BY COALESCE(scheduled_at, created_at) DESC, id DESC`).all() as PostRow[]
}

/** Sidebar counts selectable topics (styles are alternatives), plus standalone queue entries. */
export function getQueueCount(kind: QueueKind): number {
  return (getDb().prepare(`SELECT COUNT(DISTINCT COALESCE(topic_group,id)) AS n FROM posts
    WHERE ${QUEUE_SQL[kind]} AND ${IN_QUEUE_SQL}`).get() as { n: number }).n
}

export function getPendingCount(kind?: QueueKind): number {
  try {
    const row = getDb()
      .prepare(`SELECT COUNT(*) AS c FROM posts WHERE status = 'pending'${kind ? ` AND ${QUEUE_SQL[kind]}` : ''}`)
      .get() as { c: number }
    return row.c
  } catch {
    // DB 초기화 전(최초 부팅)에도 레이아웃 렌더가 죽지 않게 한다
    return 0
  }
}

export function countByStatus(): Record<PostStatus, number> {
  const rows = getDb()
    .prepare('SELECT status, COUNT(*) AS c FROM posts GROUP BY status')
    .all() as { status: PostStatus; c: number }[]
  const out = {
    draft: 0,
    pending: 0,
    approved: 0,
    publishing: 0,
    published: 0,
    failed: 0,
    rejected: 0,
  } as Record<PostStatus, number>
  for (const r of rows) out[r.status] = r.c
  return out
}

/**
 * `order: 'activity'` — 기록 화면(메시지·내 답글)용. 게시된 글은 실제로 올라간 시각, 아직 안 올라간 글은 예약·작성 시각으로
 * 최신순. 기본은 예약·작성 시각 순이다 (승인 큐는 언제 올릴 글인지가 기준이다).
 */
export function listPosts(opts: { status?: PostStatus[]; limit?: number; offset?: number; queue?: QueueKind; order?: 'schedule' | 'activity' } = {}): PostRow[] {
  const { status, limit = 100, offset = 0, queue, order = 'schedule' } = opts
  const where = [
    status?.length ? `status IN (${status.map(() => '?').join(',')})` : '',
    queue ? QUEUE_SQL[queue] : '',
  ].filter(Boolean)
  return getDb()
    .prepare(`SELECT * FROM posts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${
      order === 'activity'
        ? `COALESCE(${sqlTime('published_at')}, ${sqlTime('scheduled_at')}, ${sqlTime('created_at')}) DESC, id DESC`
        : 'COALESCE(scheduled_at, created_at) DESC'
    } LIMIT ? OFFSET ?`)
    .all(...(status ?? []), limit, offset) as PostRow[]
}

export function getPost(id: number): PostRow | undefined {
  return getDb().prepare('SELECT * FROM posts WHERE id = ?').get(id) as PostRow | undefined
}

export function getPostMedia(postId: number): PostMediaRow[] {
  return getDb()
    .prepare('SELECT * FROM post_media WHERE post_id = ? ORDER BY position')
    .all(postId) as PostMediaRow[]
}

/** 목록 화면용 — 게시물마다 따로 조회하면 행 수만큼 쿼리가 나간다. */
export function getPostMediaMany(postIds: number[]): PostMediaRow[] {
  if (postIds.length === 0) return []
  const marks = postIds.map(() => '?').join(',')
  return getDb()
    .prepare(`SELECT * FROM post_media WHERE post_id IN (${marks}) ORDER BY post_id, position`)
    .all(...postIds) as PostMediaRow[]
}

/**
 * 오늘(Asia/Seoul)의 게시 타임라인 — 홈 화면용.
 *
 * 예약 슬롯만 보면 수동으로 바로 올린 글이 화면에서 사라지므로,
 * 오늘 예약된 것과 오늘 실제로 게시된 것을 합쳐서 시간순으로 돌려준다.
 */
export function todaysSchedule(dayStartIso: string, dayEndIso: string): PostRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM posts
        WHERE (${sqlTime('scheduled_at')} >= julianday(@start) AND ${sqlTime('scheduled_at')} < julianday(@end))
           OR (${sqlTime('published_at')} >= julianday(@start) AND ${sqlTime('published_at')} < julianday(@end))
        ORDER BY CASE WHEN published_at IS NULL THEN ${sqlTime('scheduled_at')} ELSE ${sqlTime('published_at')} END`,
    )
    .all({ start: dayStartIso, end: dayEndIso }) as PostRow[]
}
