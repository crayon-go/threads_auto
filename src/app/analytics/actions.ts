'use server'

/**
 * 분석 화면 Server Action.
 *
 * 수집 잡은 6시간마다 도는데, 방금 글을 올리고 성과를 보고 싶은 사람에게 6시간은 너무 길다.
 * 그래서 수동 수집 버튼을 둔다. 호출 수는 계정 2회 + 게시물 수만큼이라 짧은 간격으로
 * 연타하면 쿼터를 태운다 → 버튼 쪽에서 로딩 중 비활성화한다.
 */
import { revalidatePath } from 'next/cache'
import { isMockMode } from '@/lib/env'
import { hasToken } from '@/lib/settings'

export type ActionResult = {
  ok: boolean
  message: string
  /** 사람이 다음에 할 일. 원문 오류만으로는 알 수 없는 경우에 채운다. */
  actions?: string[]
}

export async function collectNow(): Promise<ActionResult> {
  if (!hasToken() && !isMockMode()) {
    return { ok: false, message: '토큰이 없습니다. 설정에서 먼저 등록하세요.' }
  }

  const { collectMetrics } = await import('@/lib/services/metrics-collector')
  const r = await collectMetrics()
  revalidatePath('/analytics')
  revalidatePath('/')

  if (r.connectionChanged) {
    return { ok: false, message: '수집 중 계정 연결이 변경돼 중단했습니다. 변경 전에 이미 저장한 기록은 유지됩니다. 현재 계정을 확인한 뒤 다시 수집하세요.' }
  }

  // 계정 차단은 원문(`API access blocked.`)을 그대로 보여 주면 우리 코드나 토큰을 의심하게 된다
  if (r.blocked) {
    const { ACCESS_BLOCKED_INFO } = await import('@/lib/services/threads-error')
    return { ok: false, message: ACCESS_BLOCKED_INFO.summary, actions: ACCESS_BLOCKED_INFO.actions }
  }

  if (r.errors.length > 0 && !r.snapshot && r.postsUpdated === 0) {
    return { ok: false, message: `수집 실패: ${r.errors[0]}` }
  }

  const parts = [r.snapshot ? '계정 스냅샷 1건' : null, `게시물 ${r.postsUpdated}건`].filter(Boolean)
  const tail = r.errors.length > 0 ? ` (실패 ${r.errors.length}건)` : ''
  return { ok: true, message: `${parts.join(', ')}을 기록했습니다.${tail}` }
}
