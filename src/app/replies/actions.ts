'use server'

/**
 * 댓글 관리 Server Action.
 *
 * ⚠️ `draftNow` 와 `checkNow` 는 **수십 초 걸린다** (Claude 호출 + 게시물 수만큼 API 조회).
 * 버튼 쪽에서 진행 표시를 반드시 해야 사용자가 두 번 누르지 않는다.
 *
 * 서비스 모듈은 액션 안에서 동적 import 한다 — reply-monitor 는 content-generator →
 * sharp 까지 끌고 오므로, 답글 화면을 그냥 열기만 하는 요청이 그 비용을 물면 안 된다.
 */
import { revalidatePath } from 'next/cache'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { isMockMode } from '@/lib/env'
import { hasToken } from '@/lib/settings'
import { replyLookbackDays } from '@/lib/reply-settings'

export type ActionResult = { ok: boolean; message: string; postId?: number }

function revalidateAll() {
  revalidatePath('/replies')
  revalidatePath('/queue')
  revalidatePath('/reply-queue')
  revalidatePath('/posts')
  revalidatePath('/')
}

/**
 * '지금 확인' — 잡의 주기를 기다리지 않고 답글을 수집한다.
 *
 * 수집만 하고 초안은 만들지 않는다. 초안은 사람이 '모두 만들기'나 글별 버튼을 눌렀을 때만
 * 만든다 — 몇 개만 골라 만들면 어느 댓글이 빠졌는지 알 수 없고, 호출 비용도 사람이 정해야 한다.
 *
 * 잡과 달리 `last_reply_check_at` 을 건드리지 않는다. 사람이 눌러 본 것 때문에 다음
 * 자동 확인이 한 주기 밀리면 오히려 답글 대응이 늦어진다.
 */
/**
 * 글 하나의 댓글만 가져온다 — 기본 수집 기간이 지난 글용. 초안은 만들지 않는다.
 */
export async function checkPostAction(postId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  if (!hasToken() && !isMockMode()) return { ok: false, message: '토큰이 없습니다. 설정에서 먼저 등록하세요.' }
  const { fetchRepliesFor } = await import('@/lib/services/reply-monitor')
  let r
  try {
    r = await fetchRepliesFor(postId)
  } catch {
    revalidateAll()
    return { ok: false, message: '댓글을 가져오지 못했습니다. 잠시 후 다시 확인하세요. 자동으로 재시도하지 않습니다.' }
  }
  revalidateAll()
  if (r.postsChecked === 0 && r.errors.length === 0) return { ok: false, message: '확인할 수 없는 글입니다. 게시된 내 글인지 확인하세요.' }
  if (r.errors.length) return { ok: false, message: `댓글을 가져오지 못했습니다: ${r.errors[0]}` }
  const more = r.completedRoots ? '' : ' 댓글이 많아 아직 다 읽지 못했습니다. 한 번 더 누르면 이어서 읽습니다.'
  const gone = r.gone ? ` Threads에서 지워진 댓글 ${r.gone}개를 목록에서 뺐습니다.` : ''
  return { ok: true, message: `글 #${postId} 확인: 새 댓글 ${r.added}개.${gone}${more}` }
}

export async function checkNow(): Promise<ActionResult> {
  if (!hasToken() && !isMockMode()) {
    return { ok: false, message: '토큰이 없습니다. 설정에서 먼저 등록하세요.' }
  }

  const { fetchNewReplies } = await import('@/lib/services/reply-monitor')
  let r
  try {
    r = await fetchNewReplies()
  } catch {
    revalidateAll()
    return { ok: false, message: '수집 결과를 확인하지 못했습니다. 아래 게시물별 수집 상태를 확인하세요. 자동으로 재시도하지 않습니다.' }
  }
  revalidateAll()

  if (r.postsChecked === 0 && r.remainingRoots === 0 && r.errors.length === 0) {
    return {
      ok: true,
      message: `최근 ${replyLookbackDays()}일 안에 게시된 글이 없어 확인할 대상이 없습니다.`,
    }
  }
  const failed = r.errors.length ? ` (${r.errors.length}건 조회 실패: ${r.errors[0]})` : ''
  const counts = `게시물 ${r.postsChecked}개 확인, ${r.pagesFetched}페이지 읽음, 게시물 ${r.completedRoots}개 수집 완료.`
  const spam = r.spam ? ` 스팸 의심 ${r.spam}개를 표시했습니다.` : ''
  const gone = r.gone ? ` Threads에서 지워진 댓글 ${r.gone}개를 목록에서 뺐습니다.` : ''
  const draftHint = r.added ? ' 답글 초안은 "AI 답글 초안 모두 만들기"나 글별 버튼으로 만드세요.' : ''
  if (r.remainingRoots > 0) {
    return {
      ok: r.errors.length === 0,
      message: `일부 수집: ${counts} 새 답글 ${r.added}개를 수집했습니다.${spam}${gone}${draftHint} 미완료 게시물 ${r.remainingRoots}개가 남았습니다. 다음 자동 확인 또는 "지금 확인"으로 이어서 수집하세요. 중단된 게시물은 아래 상태를 확인하세요.${failed}`,
    }
  }
  return {
    ok: r.errors.length === 0,
    message: `${counts} ${r.added === 0 ? '이번 확인에서 수집된 새 답글은 0개입니다.' : `새 답글 ${r.added}개를 수집했습니다.`}${spam}${gone}${draftHint}${failed}`,
  }
}

/** 수집 위치만 초기화한다. API 조회는 다음 확인 때 별도로 실행한다. */
export async function resetSyncAction(postId: number, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0 ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return { ok: false, message: '게시물 ID와 수집 버전을 다시 확인하세요.' }
  }
  const { resetReplySync } = await import('@/lib/services/reply-sync')
  const result = resetReplySync(postId, expectedRevision)
  revalidatePath('/replies')
  return result
}

/**
 * 답글 초안을 대기열에 넣는다. 초안은 서버가 뒤에서 만든다 (30~60초) — 여기서 기다리면 그동안 이 탭의 다른 버튼
 * (답글 고치기 저장 등) 까지 줄을 선다. 결과는 카드에 채워진다.
 */
export async function draftNow(replyId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(replyId) || replyId <= 0) return { ok: false, message: '댓글 ID를 다시 확인하세요.' }
  if (!isClaudeConfigured()) {
    return { ok: false, message: 'Claude 키가 설정되지 않아 초안을 만들 수 없습니다.' }
  }
  const { requestDrafts } = await import('@/lib/services/background-work')
  const r = requestDrafts([replyId])
  revalidateAll()
  if (!r.added) return { ok: true, message: '이미 초안을 만드는 중입니다.' }
  return { ok: true, message: `답글 초안을 만들고 있습니다${r.ahead ? ` (앞에 ${r.ahead}개)` : ''}. 다 되면 카드에 나타납니다.` }
}

/** 답글 승인 큐의 '다시 생성' — 지금 초안을 취소하고 같은 댓글의 새 초안을 대기열에 넣는다. */
export async function regenerateReplyAction(postId: number, expectedRevision: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || !Number.isInteger(expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  if (!isClaudeConfigured()) return { ok: false, message: 'Claude 키가 설정되지 않아 초안을 만들 수 없습니다.' }
  const { regenerateReplyDraft } = await import('@/lib/services/reply-monitor')
  const { requestDrafts } = await import('@/lib/services/background-work')
  const reset = regenerateReplyDraft(postId, expectedRevision)
  if (!reset.ok) { revalidateAll(); return { ok: false, message: reset.error } }
  const r = requestDrafts([reset.replyId])
  revalidateAll()
  return { ok: true, message: `지금 초안을 취소하고 새 초안을 만들고 있습니다${r.ahead ? ` (앞에 ${r.ahead}개)` : ''}. 다 되면 이 큐에 다시 나타납니다.` }
}

/** '답글 초안 모두 만들기' — 한 묶음으로 대기열에 넣는다. 진행률은 화면이 묶음 번호로 센다. */
export async function bulkDraftAction(replyIds: number[]): Promise<ActionResult> {
  if (!Array.isArray(replyIds) || replyIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) return { ok: false, message: '댓글 ID를 다시 확인하세요.' }
  if (!isClaudeConfigured()) return { ok: false, message: 'Claude 키가 설정되지 않아 초안을 만들 수 없습니다.' }
  const { requestDrafts } = await import('@/lib/services/background-work')
  const r = requestDrafts(replyIds, { bulk: true })
  revalidateAll()
  return { ok: true, message: `답글 초안 ${r.added}개를 대기열에 넣었습니다. 서버가 하나씩 만들어 카드에 채웁니다 — 다른 버튼은 그대로 쓸 수 있습니다.` }
}

/** 아직 시작하지 않은 초안 요청을 지운다. 만드는 중인 것은 끝까지 간다. */
export async function stopDraftsAction(): Promise<ActionResult> {
  const { cancelQueuedDrafts } = await import('@/lib/services/background-work')
  const n = cancelQueuedDrafts()
  revalidateAll()
  return { ok: true, message: n ? `남은 ${n}개를 취소했습니다. 만드는 중인 것은 끝까지 만듭니다.` : '취소할 요청이 없습니다.' }
}

export async function writeReplyAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const replyId = Number(formData.get('reply_id'))
  // 브라우저가 폼 전송 때 줄바꿈을 CRLF 로 바꾼다. 그대로 비교하면 줄바꿈 있는 댓글은 매번 '변경됨' 이 된다.
  const lf = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : v)
  const text = lf(formData.get('text'))
  const original = lf(formData.get('reply_text'))
  const draftId = formData.get('draft_id') === '' ? null : Number(formData.get('draft_id'))
  const revision = formData.get('revision') === '' ? null : Number(formData.get('revision'))
  if (!Number.isSafeInteger(replyId) || replyId <= 0 || typeof text !== 'string' || typeof original !== 'string' ||
      !formData.has('draft_id') || !formData.has('revision') ||
      (draftId !== null && (!Number.isSafeInteger(draftId) || draftId <= 0)) ||
      (revision !== null && (!Number.isSafeInteger(revision) || revision < 0)) ||
      ((draftId === null) !== (revision === null))) return { ok: false, message: '댓글과 초안 버전을 다시 확인하세요.' }
  const { saveManualReply } = await import('@/lib/services/reply-monitor')
  const result = saveManualReply(replyId, text, { draftId, revision, text: original })
  revalidateAll()
  return result.ok ? { ok: true, postId: result.id, message: '직접 쓴 답글을 승인 대기로 저장했습니다. 아직 전송하지 않았습니다.' } : { ok: false, message: result.error }
}

/** 숨기기/해제 — 사람이 눌러야만 실행된다 (자동 숨김은 어디에도 없다). */
export async function toggleHide(replyId: number, hide: boolean): Promise<ActionResult> {
  if (!hasToken() && !isMockMode()) {
    return { ok: false, message: '토큰이 없어 숨기기를 실행할 수 없습니다.' }
  }
  const { hideReply } = await import('@/lib/services/reply-monitor')
  const r = await hideReply(replyId, hide)
  revalidateAll()
  return r
}

export async function ignore(replyId: number): Promise<ActionResult> {
  const { ignoreReply } = await import('@/lib/services/reply-monitor')
  const r = ignoreReply(replyId)
  revalidateAll()
  return r
}

export async function reset(replyId: number): Promise<ActionResult> {
  const { resetReply, getReply, hideReply } = await import('@/lib/services/reply-monitor')
  const reply = getReply(replyId)
  if (reply && (reply.hidden_at || (reply.hide_status && !['NOT_HUSHED','UNHUSHED'].includes(reply.hide_status)))) {
    if (!hasToken() && !isMockMode()) return { ok: false, message: '실제 Threads 숨김을 해제하려면 토큰을 등록하세요.' }
    const unhidden = await hideReply(replyId, false)
    if (!unhidden.ok) return unhidden
  }
  const r = resetReply(replyId)
  revalidateAll()
  return r
}

/**
 * 스팸 표시를 사람이 뒤집는다.
 * 판정이 틀렸을 때 되돌리지 못하면 그 답글은 초안 대상에서 영구히 빠진다.
 */
export async function setSpam(replyId: number, isSpam: boolean): Promise<ActionResult> {
  const { markSpam } = await import('@/lib/services/reply-monitor')
  const r = markSpam(replyId, isSpam)
  revalidateAll()
  return r
}

/** 만남·연락처·신상 질문 표시를 사람이 고친다. */
export async function setCautionAction(replyId: number, caution: boolean): Promise<ActionResult> {
  if (!Number.isSafeInteger(replyId) || replyId <= 0) return { ok: false, message: '댓글 ID를 다시 확인하세요.' }
  const { markCaution } = await import('@/lib/services/comment-threads')
  const r = markCaution(replyId, caution)
  revalidateAll()
  return r
}

/** 스하리 칸 — 그 사람에게 반하리를 갔다고(또는 취소) 표시한다 */
export async function markBanhariAction(replyIds: number[], done: boolean): Promise<ActionResult> {
  if (!Array.isArray(replyIds) || !replyIds.length) return { ok: false, message: '댓글을 찾을 수 없습니다.' }
  const { markBanhari } = await import('@/lib/services/shari-comments')
  const r = markBanhari(replyIds, done)
  revalidatePath('/replies')
  return r
}
