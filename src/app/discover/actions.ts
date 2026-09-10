'use server'

/**
 * 키워드 소통 Server Action.
 *
 * 이 화면의 기능은 전부 **앱 심사 승인 여부에 걸려 있다**. 미승인 상태에서는 Threads API 가
 * 오류를 주지 않고 조용히 내 글만 돌려주므로, 승인 여부를 코드가 응답을 보고 판정한다
 * (keyword-scout 의 detectApproval). 그래서 '심사 상태 확인' 버튼이 이 화면의 출발점이다.
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logInfo } from '@/lib/activity-log'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { isMockMode } from '@/lib/env'
import { getSettings, hasToken, setSettings } from '@/lib/settings'

export type ActionResult = { ok: boolean; message: string }

function revalidateAll() {
  revalidatePath('/discover')
  revalidatePath('/queue')
  revalidatePath('/')
}

const keywordsSchema = z
  .array(z.string().trim().min(1, '빈 키워드는 넣을 수 없습니다.').max(50, '키워드는 50자 이하로 입력하세요.'))
  .max(20, '키워드는 20개까지 등록할 수 있습니다.')

/** 발굴 키워드를 저장한다. 칩을 넣고 뺄 때마다 바로 불린다. */
export async function saveKeywords(keywords: string[]): Promise<ActionResult> {
  const parsed = keywordsSchema.safeParse(keywords)
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '키워드를 확인하세요.' }
  }
  const unique = [...new Set(parsed.data)]
  setSettings({ keywords: unique })
  logInfo('settings', `발굴 키워드 ${unique.length}개 저장`, { keywords: unique })
  revalidatePath('/discover')
  return { ok: true, message: `키워드 ${unique.length}개를 저장했습니다.` }
}

/**
 * 검색 1회로 심사 승인 여부를 확인한다.
 *
 * 이 호출은 App Review 제출 요건("각 권한으로 최소 1회 성공 호출")도 함께 채운다 —
 * 미승인 상태에서도 눌러 볼 이유가 있다는 뜻이다.
 */
export async function checkApproval(): Promise<ActionResult> {
  if (!hasToken() && !isMockMode()) {
    return { ok: false, message: '토큰이 없습니다. 설정에서 먼저 등록하세요.' }
  }
  const { detectApproval } = await import('@/lib/services/keyword-scout')
  const r = await detectApproval()
  revalidatePath('/discover')

  if (r.error) return { ok: false, message: `${r.reason} (${r.error})` }
  return { ok: r.approved, message: r.reason }
}

/** '지금 발굴' — 하루 2회 잡을 기다리지 않고 후보를 수집한다 (키워드 수 × 수십 초). */
export async function scoutNow(): Promise<ActionResult> {
  if (!hasToken() && !isMockMode()) {
    return { ok: false, message: '토큰이 없습니다. 설정에서 먼저 등록하세요.' }
  }
  if (getSettings().keywords.length === 0) {
    return { ok: false, message: '위에서 키워드를 먼저 등록하세요.' }
  }

  const { scoutKeywords } = await import('@/lib/services/keyword-scout')
  const r = await scoutKeywords()
  revalidateAll()

  if (r.skipped) return { ok: false, message: r.reason }
  if (r.added === 0) {
    return {
      ok: true,
      message: `키워드 ${r.keywordsChecked}개를 훑었습니다. 새 후보가 없습니다 (이미 본 글 ${r.duplicates}건).`,
    }
  }
  return {
    ok: true,
    message: `후보 ${r.added}건을 찾아 초안 ${r.drafted}건을 만들었습니다.`,
  }
}

/** 후보 글에 남길 댓글 초안을 만든다 (30~60초). */
export async function draftComment(candidateId: number): Promise<ActionResult> {
  if (!isClaudeConfigured()) {
    return { ok: false, message: 'Claude 키가 설정되지 않아 초안을 만들 수 없습니다.' }
  }
  const { draftCommentFor } = await import('@/lib/services/keyword-scout')
  const r = await draftCommentFor(candidateId)
  revalidateAll()

  if (!r.ok) return { ok: false, message: r.error }
  return {
    ok: true,
    message: r.mocked
      ? `목업 초안을 만들었습니다 (#${r.postId}). 그대로 보내지 말고 고쳐 주세요.`
      : `댓글 초안을 만들었습니다. 승인 큐에서 확인하세요. (#${r.postId})`,
  }
}

export async function skip(candidateId: number): Promise<ActionResult> {
  const { skipCandidate } = await import('@/lib/services/keyword-scout')
  const r = skipCandidate(candidateId)
  revalidateAll()
  return r
}
