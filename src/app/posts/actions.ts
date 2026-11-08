'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logInfo } from '@/lib/activity-log'
import { approvePost, createManualDraft, createSelfThread, deleteDraft, rejectPost, updateDraft, withdrawApproval, discardPost } from '@/lib/services/composer'
import { recoverPublication } from '@/lib/services/publication-recovery'
import { getPost } from '@/lib/services/queue'
import { hasToken } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { automationRunning, isSchedulerRunning } from '@/lib/scheduler'
import { STATUS_META, TEXT_LIMIT } from '@/lib/status'
import { verifyPostMedia } from '@/lib/services/media-integrity'
import { publishPost } from '@/lib/services/publisher'

export type ActionResult = { ok: boolean; message: string; postId?: number }

function revalidateAll() {
  revalidatePath('/posts')
  revalidatePath('/queue')
  revalidatePath('/reply-queue')
  revalidatePath('/replies')
  revalidatePath('/')
}

const composeSchema = z.object({
  request_id: z.uuid('작성 요청 번호가 없습니다. 화면을 새로고침하고 다시 작성하세요.'),
  text: z.string().trim().min(1, '본문을 입력하세요.').max(TEXT_LIMIT, `본문은 ${TEXT_LIMIT}자 이하여야 합니다.`),
  topic_tag: z.string().trim().max(50).nullable(),
  link_attachment: z.string().trim().nullable(),
  publish_now: z.boolean(),
})

/** 수동 작성. 즉시 게시를 고르면 승인을 건너뛰고 바로 게시한다. */
export async function createPostAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = composeSchema.safeParse({
    request_id: formData.get('request_id'),
    text: formText(formData.get('text')),
    topic_tag: emptyToNull(formData.get('topic_tag')),
    link_attachment: emptyToNull(formData.get('link_attachment')),
    publish_now: formData.get('publish_now') === 'on',
  })
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '입력값을 확인하세요.' }
  }
  const data = parsed.data

  if (data.publish_now && !hasToken() && !isMockMode()) {
    return {
      ok: false,
      message: '토큰이 없어 즉시 게시할 수 없습니다. 설정에서 토큰을 등록하거나 승인 큐로 저장하세요.',
    }
  }

  const created = createManualDraft(
    data.request_id,
    {
      text: data.text,
      topic_tag: data.topic_tag,
      link_attachment: data.link_attachment,
    },
    data.publish_now,
  )
  if (!created.ok) return { ok: false, message: created.error }

  revalidateAll()

  if (created.reused) {
    const existing = getPost(created.id)!
    return { ok: !existing.publication_uncertain && !['failed', 'rejected'].includes(existing.status), postId: created.id,
      message: `이미 저장된 글 #${created.id}을 확인했습니다. 현재 상태: ${existing.publication_uncertain ? '게시 결과 확인 필요' : STATUS_META[existing.status].label}. 새 글을 만들거나 다시 게시하지 않았습니다. 게시물 기록에서 확인하세요.` }
  }

  if (!data.publish_now) {
    return { ok: true, postId: created.id, message: `승인 큐에 저장했습니다. (#${created.id})` }
  }

  // 즉시 게시: 컨테이너 처리 대기 때문에 30초 이상 걸릴 수 있다
  const result = await publishPost(created.id, undefined, { manual: true })
  revalidateAll()
  return result.ok
    ? { ok: true, postId: created.id, message: result.warning ?? `게시했습니다.${result.permalink ? ` ${result.permalink}` : ''}` }
    : {
        ok: false,
        postId: created.id,
        message: result.retryable
          ? `게시가 지연됐습니다: ${result.error} 게시물 목록에 남아 있으며, 스케줄러 실행 시 재시도합니다.`
          : `게시 실패: ${result.error}`,
      }
}

export async function publishNowAction(postId: number, expectedRevision: number): Promise<ActionResult> {
  if (!hasToken() && !isMockMode()) {
    return { ok: false, message: '토큰이 없습니다. 설정에서 먼저 등록하세요.' }
  }
  const post = getPost(postId)
  if (!post) return { ok: false, message: '게시물을 찾을 수 없습니다.' }
  if (!Number.isInteger(expectedRevision) || post.content_revision !== expectedRevision) return { ok: false, message: '글이 변경됐습니다. 새 내용을 확인하고 다시 게시하세요.' }
  try { await verifyPostMedia(postId, { allowAvailable: true }) } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '첨부 파일을 확인하지 못했습니다.' }
  }

  // publishPost 는 approved 상태에서만 잠금을 얻는다
  if (post.status !== 'approved') {
    const approved = approvePost(postId, expectedRevision)
    if (!approved.ok) return { ok: false, message: approved.error }
  }

  // 실제 게시는 서버가 뒤에서 순서대로 한다. 여기서 기다리면 이 탭의 다른 버튼까지 줄을 선다.
  const { requestPublish } = await import('@/lib/services/background-work')
  const { ahead } = requestPublish(postId, expectedRevision)
  revalidateAll()
  return { ok: true, message: ahead ? `게시 대기열에 넣었습니다. 앞에 ${ahead}개가 있습니다 — 순서대로 올립니다.` : '게시를 시작했습니다. 다 되면 카드에 게시됨으로 바뀝니다.' }
}

/** 게시 대기 취소 — 쉬는 중이든 뒤에 밀려 있든. 글은 승인 대기로 돌아간다. 이미 올리는 중이면 취소하지 않는다. */
export async function cancelPublishAction(postId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { cancelPublish } = await import('@/lib/services/background-work')
  const r = cancelPublish(postId)
  revalidateAll()
  return r
}

export async function approveAction(postId: number, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isInteger(expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 승인하세요.' }
  try { await verifyPostMedia(postId, { allowAvailable: true }) } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '첨부 파일을 확인하지 못했습니다.' }
  }
  const r = approvePost(postId, expectedRevision)
  revalidateAll()
  if (!r.ok) return { ok: false, message: r.error }
  // "다음 게시 주기" 는 스케줄러가 돌 때만 참말이다. 꺼져 있으면 승인된 글은 게시물
  // 화면에 approved 로 남아 있을 뿐 아무 일도 일어나지 않는다 — 그걸 그대로 말해 준다.
  return {
    ok: true,
    message: automationRunning().posts || (getPost(postId)?.type === 'reply' && isSchedulerRunning())
      ? '승인했습니다. 2분 주기로 예약·활동 시간·하루 상한·최소 간격을 확인해 게시합니다.'
      : '승인했습니다. 게시글 자동화가 꺼져 있어 자동으로는 올라가지 않습니다 — \'바로 게시\' 를 누르거나 스케줄링 관리에서 게시글 자동화를 켜세요.',
  }
}

/** 거절. 사유는 선택이고, 적으면 다음 생성 프롬프트에 "이런 글은 쓰지 마라" 로 들어간다. */
export async function rejectAction(postId: number, reason: string | undefined, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isInteger(expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const trimmed = reason?.trim().slice(0, 300) || null
  const reply = getPost(postId)?.type === 'reply'
  const r = rejectPost(postId, trimmed, expectedRevision)
  revalidateAll()
  if (!r.ok) return { ok: false, message: r.error }
  if (reply) {
    return { ok: true, message: `거절했습니다. 이 댓글은 '응답 거절'로 옮겼습니다.${trimmed ? ' 사유는 다음 답글 초안을 만들 때 반영됩니다.' : ''}` }
  }
  return {
    ok: true,
    message: trimmed ? '거절했습니다. 사유는 다음 글을 쓸 때 반영됩니다.' : '거절했습니다.',
  }
}

/** 메시지 승인 큐의 '삭제' — 바로 지운다. 사유를 적었을 때만 다음 글을 쓸 때 참고한다. */
export async function discardAction(postId: number, reason: string | undefined, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isInteger(expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const r = discardPost(postId, reason ?? null, expectedRevision)
  revalidateAll()
  if (!r.ok) return { ok: false, message: r.error }
  if (!r.noted) return { ok: true, message: '삭제했습니다.' }
  // 글자로는 새 사유여도 뜻이 같은 항목이 있을 수 있다 — 응답을 보낸 뒤 AI 로 비교해 합친다
  if (!r.merged && r.ruleId !== null) {
    const { isClaudeConfigured } = await import('@/lib/clients/claude')
    if (isClaudeConfigured()) {
      const [{ inBackground }, { mergeSameMeaning }] = await Promise.all([import('@/lib/services/background-work'), import('@/lib/services/deletion-rules')])
      inBackground(() => mergeSameMeaning(r.ruleId!))
    }
  }
  return { ok: true, message: r.merged ? "삭제했습니다. 같은 사유가 이미 '쓰지 말 것' 목록에 있어 합쳤습니다." : "삭제했습니다. 사유를 '쓰지 말 것' 목록에 넣었습니다. 페르소나 화면에서 볼 수 있습니다." }
}

export async function deleteAction(postId: number, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isInteger(expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const r = deleteDraft(postId, expectedRevision)
  revalidateAll()
  return r.ok ? { ok: true, message: '삭제했습니다.' } : { ok: false, message: r.error }
}

const editSchema = z.object({
  id: z.coerce.number().int().positive(),
  revision: z.number().int().nonnegative(),
  text: z.string().trim().max(TEXT_LIMIT),
  topic_tag: z.string().trim().max(50).nullable(),
  link_attachment: z.string().trim().nullable(),
})

export async function updatePostAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = editSchema.safeParse({
    id: formData.get('id'),
    revision: formData.has('revision') ? Number(formData.get('revision')) : undefined,
    text: formText(formData.get('text')),
    topic_tag: emptyToNull(formData.get('topic_tag')),
    link_attachment: emptyToNull(formData.get('link_attachment')),
  })
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '입력값을 확인하세요.' }
  }
  const { id, revision, ...content } = parsed.data
  const patch: Parameters<typeof updateDraft>[1] = content
  if (formData.has('scheduled_at')) {
    const value = formData.get('scheduled_at')
    if (typeof value !== 'string') return { ok: false, message: '예약 시각을 확인하세요.' }
    if (value === '') patch.scheduled_at = null
    else {
      const timestamp = Date.parse(`${value}+09:00`)
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || !Number.isFinite(timestamp) || timestamp <= Date.now() ||
          new Date(timestamp + 9 * 60 * 60 * 1000).toISOString().slice(0, 16) !== value) {
        return { ok: false, message: '예약 시각은 올바른 미래 시각(KST)으로 입력하세요.' }
      }
      patch.scheduled_at = new Date(timestamp).toISOString()
    }
  }
  const r = updateDraft(id, patch, revision)
  revalidateAll()
  return r.ok ? { ok: true, postId: id, message: '수정했습니다. 새 내용을 확인하고 다시 승인하세요.' } : { ok: false, message: r.error }
}

export async function withdrawApprovalAction(postId: number, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0 || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return { ok: false, message: '게시물과 버전을 확인하세요.' }
  const result = withdrawApproval(postId, expectedRevision)
  revalidateAll()
  return result.ok ? { ok: true, postId, message: '승인을 철회했습니다. 승인 큐에서 다시 확인하세요.' } : { ok: false, message: result.error }
}

export async function recoverPublicationAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const postId = Number(formData.get('id'))
  const revision = formData.has('revision') ? Number(formData.get('revision')) : NaN
  const identifier = formData.get('identifier')
  if (typeof identifier !== 'string') return { ok: false, message: '실제 게시물의 URL 또는 숫자 미디어 ID를 입력하세요.' }
  const result = await recoverPublication(postId, revision, identifier, formData.get('confirmed') === 'on')
  revalidateAll()
  return result.ok ? { ok: true, postId, message: '확인한 게시 기록을 연결했습니다. 새로 게시하지 않았습니다.' } : { ok: false, message: result.error }
}

const threadSchema = z.object({
  parent_post_id: z.coerce.number().int().positive(),
  text: z.string().trim().min(1, '이어쓸 내용을 입력하세요.').max(TEXT_LIMIT),
})

/** 내 게시물에 스레드를 이어쓴다. */
export async function createThreadAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = threadSchema.safeParse({
    parent_post_id: formData.get('parent_post_id'),
    text: formText(formData.get('text')),
  })
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '입력값을 확인하세요.' }
  }
  const created = createSelfThread(parsed.data.parent_post_id, parsed.data.text)
  if (!created.ok) return { ok: false, message: created.error }

  logInfo('composer', `이어쓰기 초안 생성 #${created.id}`, { parent: parsed.data.parent_post_id })
  revalidateAll()
  return { ok: true, postId: created.id, message: `이어쓰기 초안을 만들었습니다. (#${created.id})` }
}

function emptyToNull(v: FormDataEntryValue | null): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  return s === '' ? null : s
}

/** 브라우저는 폼을 보낼 때 줄바꿈을 CRLF 로 바꾼다. 저장값·글자 수가 화면과 같도록 LF 로 되돌린다. */
function formText(v: FormDataEntryValue | null): FormDataEntryValue {
  return typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : (v ?? '')
}
