/**
 * 게시물 초안 생성·수정·상태 전이.
 * 수동 작성 화면과 승인 큐, 그리고 Phase 4의 AI 생성기가 모두 여기를 거친다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { getPost, type PostRow } from '@/lib/services/queue'
import { getSettings } from '@/lib/settings'
import { TEXT_LIMIT, validateTopicTag, type MediaType, type PostType } from '@/lib/status'
import { SQL_NOW } from '@/lib/time'

export type DraftInput = {
  type?: PostType
  text: string
  media_type?: MediaType
  topic_tag?: string | null
  link_attachment?: string | null
  reply_to_threads_id?: string | null
  parent_post_id?: number | null
  scheduled_at?: string | null
}

/**
 * 본문/태그 검증. UI와 서비스가 같은 규칙을 쓰도록 한 곳에 둔다.
 *
 * `allowEmpty` 는 **아직 본문이 없는 예약 슬롯**을 위한 것이다 — 스케줄러(daily-planner)와
 * AI 생성기가 미디어 배정에 쓸 post_id 를 먼저 얻어야 해서 빈 레코드를 만든다.
 * 이 글들은 `draft` 상태로만 존재하고, 승인 큐가 본문 없는 글의 승인 버튼을 막는다.
 */
export function validateDraft(input: DraftInput, opts: { allowEmpty?: boolean } = {}): string | null {
  const len = [...input.text].length
  const mediaType = input.media_type ?? 'TEXT'
  if (mediaType === 'TEXT' && len === 0 && !opts.allowEmpty) return '본문을 입력하세요.'
  if (len > TEXT_LIMIT) return `본문이 ${len}자입니다. ${TEXT_LIMIT}자 이하로 줄이세요.`

  if (input.topic_tag) {
    const tagError = validateTopicTag(input.topic_tag)
    if (tagError) return tagError
  }
  if (input.link_attachment) {
    if (mediaType !== 'TEXT') return '링크 첨부는 텍스트 게시물에만 사용할 수 있습니다.'
    if (!/^https?:\/\//.test(input.link_attachment)) {
      return '링크는 http:// 또는 https:// 로 시작해야 합니다.'
    }
  }
  return null
}

/**
 * 초안을 만든다.
 *
 * 상태는 설정을 따른다: 자동 게시 모드면 곧바로 approved, 아니면 pending(승인 대기).
 * `immediate` 를 주면 예약 없이 다음 publisher 주기에 바로 게시된다.
 */
export function createDraft(
  input: DraftInput,
  opts: {
    immediate?: boolean
    forceStatus?: 'pending' | 'approved' | 'draft'
    /** 본문 없는 예약 슬롯 허용 (스케줄러·AI 생성기 전용) */
    allowEmpty?: boolean
  } = {},
): { ok: true; id: number } | { ok: false; error: string } {
  const invalid = validateDraft(input, { allowEmpty: opts.allowEmpty })
  if (invalid) return { ok: false, error: invalid }

  const settings = getSettings()
  const status = opts.forceStatus ?? (settings.auto_publish ? 'approved' : 'pending')

  const res = getDb()
    .prepare(
      // created_at/updated_at 을 명시한다 — 이미 만들어진 DB 는 CREATE TABLE IF NOT EXISTS
      // 로 DEFAULT 를 바꿀 수 없어서 컬럼 기본값에 맡기면 예전(타임존 없는) 형식이 들어온다.
      `INSERT INTO posts
         (type, status, text, media_type, topic_tag, link_attachment,
          reply_to_threads_id, parent_post_id, scheduled_at, created_at, updated_at)
       VALUES (@type, @status, @text, @media_type, @topic_tag, @link_attachment,
               @reply_to_threads_id, @parent_post_id, @scheduled_at,
               ${SQL_NOW}, ${SQL_NOW})`,
    )
    .run({
      type: input.type ?? 'post',
      status,
      text: input.text,
      media_type: input.media_type ?? 'TEXT',
      topic_tag: input.topic_tag?.trim() || null,
      link_attachment: input.link_attachment?.trim() || null,
      reply_to_threads_id: input.reply_to_threads_id ?? null,
      parent_post_id: input.parent_post_id ?? null,
      scheduled_at: opts.immediate ? null : (input.scheduled_at ?? null),
    })

  const id = Number(res.lastInsertRowid)
  logInfo('composer', `초안 생성 #${id} (${status})`, {
    type: input.type ?? 'post',
    mediaType: input.media_type ?? 'TEXT',
  })
  return { ok: true, id }
}

/** 승인 큐에서 텍스트/태그를 고친다. 이미 게시된 글은 수정하지 않는다. */
export function updateDraft(
  id: number,
  patch: Pick<DraftInput, 'text' | 'topic_tag' | 'link_attachment'>,
): { ok: true } | { ok: false; error: string } {
  const post = getPost(id)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  if (post.status === 'published' || post.status === 'publishing') {
    return { ok: false, error: '이미 게시된 글은 수정할 수 없습니다.' }
  }

  const invalid = validateDraft({ ...patch, media_type: post.media_type })
  if (invalid) return { ok: false, error: invalid }

  getDb()
    .prepare(
      `UPDATE posts
          SET text=@text, topic_tag=@topic_tag, link_attachment=@link_attachment,
              updated_at=${SQL_NOW}
        WHERE id=@id`,
    )
    .run({
      id,
      text: patch.text,
      topic_tag: patch.topic_tag?.trim() || null,
      link_attachment: patch.link_attachment?.trim() || null,
    })
  return { ok: true }
}

/**
 * 승인. pending/draft/failed 에서만 approved 로 간다.
 * failed 를 다시 승인하면 attempt_count 를 0으로 되돌려 재시도 여력을 준다.
 */
export function approvePost(id: number): { ok: true } | { ok: false; error: string } {
  const res = getDb()
    .prepare(
      `UPDATE posts
          SET status='approved', error=NULL, attempt_count=0, updated_at=${SQL_NOW}
        WHERE id=? AND status IN ('pending','draft','failed','rejected')`,
    )
    .run(id)
  if (res.changes !== 1) {
    const post = getPost(id)
    return {
      ok: false,
      error: post ? `현재 상태(${post.status})에서는 승인할 수 없습니다.` : '게시물을 찾을 수 없습니다.',
    }
  }
  logInfo('composer', `승인 #${id}`)
  return { ok: true }
}

/**
 * 거절. 사유는 선택이지만 적으면 다음 생성 프롬프트에 "이런 글은 쓰지 마라" 로 들어간다
 * (content-generator 의 recentRejections). 사유 없는 거절도 본문은 같은 목록에 실린다.
 */
export function rejectPost(
  id: number,
  reason: string | null = null,
): { ok: true } | { ok: false; error: string } {
  const res = getDb()
    .prepare(
      `UPDATE posts SET status='rejected', reject_reason=?, updated_at=${SQL_NOW}
        WHERE id=? AND status IN ('pending','draft','approved','failed')`,
    )
    .run(reason?.trim() || null, id)
  if (res.changes !== 1) return { ok: false, error: '거절할 수 없는 상태입니다.' }
  logInfo('composer', `거절 #${id}`, reason ? { reason } : undefined)
  return { ok: true }
}

/** 게시되지 않은 글 삭제. 게시된 글은 기록으로 남긴다. */
export function deleteDraft(id: number): { ok: true } | { ok: false; error: string } {
  const post = getPost(id)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  if (post.status === 'published' || post.status === 'publishing') {
    return { ok: false, error: '게시된 글은 삭제할 수 없습니다. 기록으로 남습니다.' }
  }
  getDb().prepare('DELETE FROM posts WHERE id = ?').run(id)
  logWarn('composer', `초안 삭제 #${id}`)
  return { ok: true }
}

/**
 * 내 게시물에 스레드를 이어쓴다 (self_thread).
 * 대상은 이미 게시된 내 글이어야 한다 — threads_media_id 가 있어야 reply_to_id 를 넣을 수 있다.
 */
export function createSelfThread(
  parentPostId: number,
  text: string,
): { ok: true; id: number } | { ok: false; error: string } {
  const parent = getPost(parentPostId)
  if (!parent) return { ok: false, error: '원글을 찾을 수 없습니다.' }
  if (!parent.threads_media_id) {
    return { ok: false, error: '아직 게시되지 않은 글에는 이어쓸 수 없습니다.' }
  }
  return createDraft({
    type: 'self_thread',
    text,
    media_type: 'TEXT',
    reply_to_threads_id: parent.threads_media_id,
    parent_post_id: parent.id,
  })
}

/** 승인 큐 화면에서 쓰는 목록 (미디어 개수 포함). */
export function listForApproval(limit = 50): (PostRow & { media_count: number })[] {
  return getDb()
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM post_media m WHERE m.post_id = p.id) AS media_count
         FROM posts p
        WHERE p.status IN ('pending','draft')
        ORDER BY COALESCE(p.scheduled_at, p.created_at)
        LIMIT ?`,
    )
    .all(limit) as (PostRow & { media_count: number })[]
}
