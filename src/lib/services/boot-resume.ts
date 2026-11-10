/**
 * 서버가 켜질 때 한 번 — 꺼지기 전에 하던 일을 이어서 한다 (2026-11-10 사용자: "서버를 끄더라도 다시 이어서 진행되게").
 *
 * DB 에 남아 있어 원래 이어지던 것: 게시 대기열(자동 답글 포함)·답글 간격, 답글 초안 대기열, 예약 슬롯과 하루 계획,
 * 댓글 확인 시각, 쿠팡글 자리 채우기. 여기서는 '하는 중' 표시를 바로 풀고 대기열을 다시 돌린다.
 * 메모리에만 있던 것은 resume-state 에 적어 두었다가 다시 시작한다: 사진 변형 대기열(AI 티 다시 만들기 포함),
 * 사진 일괄 검사, 쿠팡 수동 작업(쿠팡글 만들기·다른 상품으로·실적 받기).
 *
 * 게시하다 끊긴 글은 실제로 올라갔는지 모르므로 다시 올리지 않고 '확인 필요' 로 둔다 (중복 게시를 막는다).
 */
import { logInfo, logWarn } from '@/lib/activity-log'

export async function resumeAfterRestart(): Promise<void> {
  const steps: [string, () => unknown][] = [
    ['게시·초안 대기열', async () => (await import('@/lib/services/background-work')).resumeBackgroundWork({ boot: true })],
    ['사진 변형 대기열', async () => (await import('@/lib/services/variation-queue')).restoreVariationQueue()],
    ['사진 일괄 검사', async () => (await import('@/lib/services/media-screener')).resumeBulkScreen()],
    ['쿠팡 작업', async () => (await import('@/lib/coupang/posts')).resumeCoupangTask()],
  ]
  // 하나가 실패해도 나머지는 이어서 한다
  for (const [label, step] of steps) {
    try {
      await step()
    } catch (error) {
      logWarn('boot', `${label}를 이어서 시작하지 못했습니다`, { error: error instanceof Error ? error.message : String(error) })
    }
  }
  logInfo('boot', '꺼지기 전에 하던 작업을 이어서 시작했습니다')
}
