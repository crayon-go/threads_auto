/**
 * 게시물 초안 생성·수정·상태 전이.
 * 수동 작성 화면과 승인 큐, 그리고 Phase 4의 AI 생성기가 모두 여기를 거친다.
 */
import { createHash } from 'node:crypto'
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { getPost, type PostRow } from '@/lib/services/queue'
import { getSettings } from '@/lib/settings'
import { TEXT_LIMIT, validateTopicTag, type MediaType, type PostType } from '@/lib/status'
import { SQL_NOW, nowIso, sqlTime } from '@/lib/time'
import { noteDiscardedTopic } from '@/lib/services/discarded-topics'
import { mergeDeletionRule } from '@/lib/deletion-rule-merge'
import { mutationBlocked } from '@/lib/services/post-safety'
import { reacquirePostAssets, releasePostAssets } from '@/lib/services/media-bindings'
import { replyPublishBlockReason } from '@/lib/services/reply-safety'

export type DraftInput = {
  type?: PostType
  text: string
  media_type?: MediaType
  topic_tag?: string | null
  link_attachment?: string | null
  reply_to_threads_id?: string | null
  parent_post_id?: number | null
  scheduled_at?: string | null
  generated_by?: 'ai' | 'mock' | null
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
  const status = input.generated_by === 'mock' ? 'pending' : opts.forceStatus ?? (settings.auto_publish ? 'approved' : 'pending')

  const res = getDb()
    .prepare(
      // created_at/updated_at 을 명시한다 — 이미 만들어진 DB 는 CREATE TABLE IF NOT EXISTS
      // 로 DEFAULT 를 바꿀 수 없어서 컬럼 기본값에 맡기면 예전(타임존 없는) 형식이 들어온다.
      `INSERT INTO posts
         (type, status, text, media_type, topic_tag, link_attachment,
          reply_to_threads_id, parent_post_id, scheduled_at, generated_by, content_checked_at, created_at, updated_at)
       VALUES (@type, @status, @text, @media_type, @topic_tag, @link_attachment,
               @reply_to_threads_id, @parent_post_id, @scheduled_at, @generated_by, @content_checked_at,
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
      generated_by: input.generated_by ?? null,
      content_checked_at: input.text.trim() ? nowIso() : null,
    })

  const id = Number(res.lastInsertRowid)
  logInfo('composer', `초안 생성 #${id} (${status})`, {
    type: input.type ?? 'post',
    mediaType: input.media_type ?? 'TEXT',
  })
  return { ok: true, id }
}

export function createManualDraft(
  requestKey: string,
  input: Pick<DraftInput, 'text' | 'topic_tag' | 'link_attachment'>,
  publishNow: boolean,
): { ok: true; id: number; reused: boolean } | { ok: false; error: string } {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) {
    return { ok: false, error: '작성 요청 번호가 올바르지 않습니다.' }
  }
  const payload = { text: input.text.trim(), topic_tag: input.topic_tag?.trim() || null,
    link_attachment: input.link_attachment?.trim() || null, publishNow }
  const invalid = validateDraft(payload)
  if (invalid) return { ok: false, error: invalid }
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const key = requestKey.toLowerCase()
  const db = getDb()
  return db.transaction(() => {
    const receipt = db.prepare('SELECT request_fingerprint,post_id FROM compose_requests WHERE request_key=?').get(key) as
      { request_fingerprint: string; post_id: number } | undefined
    if (receipt) {
      if (receipt.request_fingerprint !== fingerprint) return { ok: false as const, error: '이미 사용한 작성 요청의 내용이 달라졌습니다. 기존 글을 확인하고 새 글 작성을 시작하세요.' }
      if (!getPost(receipt.post_id)) return { ok: false as const, error: '이 요청으로 만든 글은 삭제되었습니다. 같은 요청으로 다시 만들지 않습니다.' }
      return { ok: true as const, id: receipt.post_id, reused: true }
    }
    const created = createDraft(payload, { immediate: publishNow, forceStatus: publishNow ? 'approved' : 'pending' })
    if (!created.ok) return created
    db.prepare('INSERT INTO compose_requests(request_key,request_fingerprint,post_id,created_at) VALUES (?,?,?,?)')
      .run(key, fingerprint, created.id, nowIso())
    return { ok: true as const, id: created.id, reused: false }
  }).immediate()
}

/** 승인 큐에서 텍스트/태그를 고친다. 이미 게시된 글은 수정하지 않는다. */
export function updateDraft(
  id: number,
  patch: Pick<DraftInput, 'text' | 'topic_tag' | 'link_attachment' | 'scheduled_at'>,
  expectedRevision?: number,
): { ok: true } | { ok: false; error: string } {
  const post = getPost(id)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  const blocked = mutationBlocked(post)
  if (blocked) return { ok: false, error: blocked }
  if (expectedRevision !== undefined && post.content_revision !== expectedRevision) return { ok: false, error: '글이 변경됐습니다. 새 내용을 확인하고 다시 수정하세요.' }

  const invalid = validateDraft({ ...patch, media_type: post.media_type })
  if (invalid) return { ok: false, error: invalid }

  const changed = getDb()
    .prepare(
      `UPDATE posts
          SET text=@text, topic_tag=@topic_tag, link_attachment=@link_attachment,
              scheduled_at=CASE WHEN @change_schedule THEN @scheduled_at ELSE scheduled_at END,
              status='pending', content_revision=content_revision+1,
              point=CASE WHEN @body_changed THEN NULL ELSE point END,
              angle=CASE WHEN @body_changed THEN NULL ELSE angle END,
              voice=CASE WHEN @body_changed THEN NULL ELSE voice END,
              generated_by=CASE WHEN @body_changed THEN NULL ELSE generated_by END,
              threads_container_id=NULL, container_fingerprint=NULL,
              error=CASE WHEN @body_changed=0 AND error LIKE '검토 필요:%' THEN error ELSE NULL END,
              content_checked_at=@checked_at, publish_checked_at=NULL, publish_dispatched_at=NULL,
              updated_at=${SQL_NOW}
        WHERE id=@id AND content_revision=@revision AND generation_token IS NULL
          AND publication_uncertain=0 AND status NOT IN ('published','publishing')`,
    )
    .run({
      id,
      revision: post.content_revision,
      checked_at: nowIso(),
      text: patch.text,
      body_changed: patch.text !== post.text ? 1 : 0,
      topic_tag: patch.topic_tag?.trim() || null,
      link_attachment: patch.link_attachment?.trim() || null,
      change_schedule: patch.scheduled_at !== undefined ? 1 : 0,
      scheduled_at: patch.scheduled_at ?? null,
    })
  if (changed.changes !== 1) return { ok: false, error: '글 상태가 변경됐습니다. 다시 확인하세요.' }
  return { ok: true }
}

/**
 * 승인. pending/draft/failed 에서만 approved 로 간다.
 * failed 를 다시 승인하면 attempt_count 를 0으로 되돌려 재시도 여력을 준다.
 */
export function approvePost(id: number, expectedRevision?: number): { ok: true } | { ok: false; error: string } {
  return getDb().transaction((): { ok: true } | { ok: false; error: string } => {
  const current = getPost(id)
  if (!current) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  const blocked = mutationBlocked(current)
  if (blocked) return { ok: false, error: blocked }
  if (!['pending', 'draft', 'failed', 'rejected'].includes(current.status)) return { ok: false, error: '승인 대기 상태의 글만 승인할 수 있습니다.' }
  if (expectedRevision !== undefined && current.content_revision !== expectedRevision) return { ok: false, error: '글이 변경됐습니다. 새 내용을 확인하고 다시 승인하세요.' }
  if (current.generated_by === 'mock') return { ok: false, error: '목업 문장입니다. 직접 수정하거나 실제 문장을 생성한 뒤 승인하세요.' }
  const invalid = validateDraft({ text: current.text, media_type: current.media_type,
    topic_tag: current.topic_tag, link_attachment: current.link_attachment })
  if (invalid) return { ok: false, error: invalid }
  const replyError = replyPublishBlockReason(current)
  if (replyError) return { ok: false, error: replyError }
  const mediaError = reacquirePostAssets(id)
  if (mediaError) return { ok: false, error: mediaError }
  const res = getDb()
    .prepare(
      `UPDATE posts
          SET status='approved', error=NULL, attempt_count=0, updated_at=${SQL_NOW},
              content_checked_at=@now, publish_checked_at=NULL,
              scheduled_at=CASE WHEN ${sqlTime('scheduled_at')} <= julianday(@compare_now) OR ${sqlTime('scheduled_at')} IS NULL
                THEN NULL ELSE scheduled_at END
        WHERE id=@id AND content_revision=@revision AND generation_token IS NULL AND publication_uncertain=0
          AND status IN ('pending','draft','failed','rejected')`,
    )
    .run({ id, revision: current.content_revision, now: nowIso(), compare_now: new Date().toISOString() })
  if (res.changes !== 1) {
    const post = getPost(id)
    return {
      ok: false,
      error: post ? `현재 상태(${post.status})에서는 승인할 수 없습니다.` : '게시물을 찾을 수 없습니다.',
    }
  }
  logInfo('composer', `승인 #${id}`)
  return { ok: true }
  }).immediate()
}

export function withdrawApproval(id: number, expectedRevision: number): { ok: true } | { ok: false; error: string } {
  const post = getPost(id)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  const blocked = mutationBlocked(post)
  if (blocked) return { ok: false, error: blocked }
  const changed = getDb().prepare(`UPDATE posts SET status='pending', content_revision=content_revision+1,
    publish_checked_at=NULL, error=NULL, updated_at=${SQL_NOW}
    WHERE id=? AND status='approved' AND content_revision=? AND publication_uncertain=0 AND generation_token IS NULL`)
    .run(id, expectedRevision)
  return changed.changes === 1 ? { ok: true } : { ok: false, error: '글 상태가 변경됐습니다. 현재 상태를 다시 확인하세요.' }
}

/**
 * 거절. 사유는 선택이지만 적으면 다음 생성 프롬프트에 "이런 글은 쓰지 마라" 로 들어간다
 * (content-generator 의 recentRejections). 사유 없는 거절도 본문은 같은 목록에 실린다.
 */
export function rejectPost(
  id: number,
  reason: string | null = null,
  expectedRevision?: number,
): { ok: true } | { ok: false; error: string } {
  return getDb().transaction((): { ok: true } | { ok: false; error: string } => {
  const post = getPost(id)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  const blocked = mutationBlocked(post)
  if (blocked) return { ok: false, error: blocked }
  if (expectedRevision !== undefined && post.content_revision !== expectedRevision) return { ok: false, error: '글이 변경됐습니다. 새 내용을 확인하세요.' }
  const res = getDb()
    .prepare(
      `UPDATE posts SET status='rejected', reject_reason=?, content_revision=content_revision+1, updated_at=${SQL_NOW}
        WHERE id=? AND content_revision=? AND generation_token IS NULL AND publication_uncertain=0
          AND status IN ('pending','draft','approved','failed')`,
    )
    .run(reason?.trim() || null, id, post.content_revision)
  if (res.changes !== 1) return { ok: false, error: '거절할 수 없는 상태입니다.' }
  releasePostAssets(id)
  // 답글 초안을 거절했다 = 이 댓글에는 답하지 않겠다. 생성 대기로 되돌리지 않고 '응답 거절' 로 둔다.
  if (post.type === 'reply' && post.reply_to_threads_id) {
    getDb().prepare(`UPDATE incoming_replies SET status='ignored', skip_reason=NULL, declined_at=${SQL_NOW}, decline_reason=?
      WHERE threads_reply_id=? AND (replied_post_id=? OR replied_post_id IS NULL) AND status IN ('new','drafted')`)
      .run(reason?.trim() || null, post.reply_to_threads_id, id)
  }
  logInfo('composer', `거절 #${id}`, reason ? { reason } : undefined)
  return { ok: true }
  }).immediate()
}

/**
 * 승인 큐의 '삭제'. 글을 바로 지운다 — 게시물 기록에도 남지 않는다.
 * 사유를 적으면 '쓰지 말 것' 목록에 넣는다 — 같은 사유가 있으면 합친다. 사유가 없으면 아무 데도 남기지 않는다.
 */
export function discardPost(id: number, reason: string | null, expectedRevision: number): { ok: true; noted: boolean; ruleId: number | null; merged: boolean } | { ok: false; error: string } {
  return getDb().transaction((): { ok: true; noted: boolean; ruleId: number | null; merged: boolean } | { ok: false; error: string } => {
    const post = getPost(id)
    if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
    if (post.type === 'reply') return { ok: false, error: '답글 초안은 삭제하지 않고 거절합니다. 답글 승인 큐에서 거절하세요.' }
    const note = reason?.trim().slice(0, 300) || null
    const deleted = deleteDraft(id, expectedRevision)
    if (!deleted.ok) return deleted
    noteDiscardedTopic(post)
    if (!note) return { ok: true, noted: false, ruleId: null, merged: false }
    const rule = mergeDeletionRule(getDb(), note, post.text)
    return { ok: true, noted: true, ruleId: rule.id, merged: rule.merged }
  }).immediate()
}

/** 게시되지 않은 글 삭제. 게시된 글은 기록으로 남긴다. */
export function deleteDraft(id: number, expectedRevision?: number): { ok: true } | { ok: false; error: string } {
  return getDb().transaction((): { ok: true } | { ok: false; error: string } => {
  const post = getPost(id)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  const blocked = mutationBlocked(post)
  if (blocked) return { ok: false, error: blocked }
  if (expectedRevision !== undefined && post.content_revision !== expectedRevision) return { ok: false, error: '글이 변경됐습니다. 새 내용을 확인하세요.' }
  releasePostAssets(id)
  const result = getDb().prepare("DELETE FROM posts WHERE id=? AND content_revision=? AND generation_token IS NULL AND publication_uncertain=0 AND status NOT IN ('published','publishing')").run(id, post.content_revision)
  if (result.changes !== 1) return { ok: false, error: '글 상태가 변경됐습니다. 다시 확인하세요.' }
  logWarn('composer', `초안 삭제 #${id}`)
  return { ok: true }
  }).immediate()
}

/**
 * 내 게시물에 스레드를 이어쓴다 (self_thread).
 * 대상은 이미 게시된 내 글이어야 한다 — threads_media_id 가 있어야 reply_to_id 를 넣을 수 있다.
 */
export function createSelfThread(
  parentPostId: number,
  text: string,
  generatedBy: 'ai' | 'mock' | null = null,
): { ok: true; id: number } | { ok: false; error: string } {
  const parent = getPost(parentPostId)
  if (!parent) return { ok: false, error: '원글을 찾을 수 없습니다.' }
  if (parent.status !== 'published' || !parent.threads_media_id || parent.publication_uncertain || parent.generation_token) {
    return { ok: false, error: '아직 게시되지 않은 글에는 이어쓸 수 없습니다.' }
  }
  return createDraft({
    type: 'self_thread',
    text,
    media_type: 'TEXT',
    reply_to_threads_id: parent.threads_media_id,
    parent_post_id: parent.id,
    generated_by: generatedBy,
  }, { forceStatus: 'pending' })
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
