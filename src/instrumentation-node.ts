import { getDb } from '@/lib/db'
import { logInfo } from '@/lib/activity-log'
import { isSchedulerEnabled } from '@/lib/env'

declare global {
  var __threadsAutoBooted: boolean | undefined
}

/**
 * 부팅 시 1회: DB 마이그레이션 → (설정 시) 스케줄러 등록.
 * HMR 로 이 모듈이 다시 평가될 수 있으므로 globalThis 플래그로 막는다.
 */
if (!globalThis.__threadsAutoBooted) {
  globalThis.__threadsAutoBooted = true

  try {
    getDb() // 스키마 적용 + 기본 설정 시딩 (멱등)
    logInfo('boot', 'DB 준비 완료')
  } catch (err) {
    console.error('[boot] DB 초기화 실패', err)
  }

  // 토큰 자동 갱신은 스케줄러와 따로 돈다 — 스케줄러를 꺼 두고 써도 토큰이 만료되지 않게
  import('@/lib/services/token-autorefresh')
    .then((m) => m.startTokenAutoRefresh())
    .catch((err) => console.error('[boot] 토큰 자동 갱신 시작 실패', err))

  // 지표 수집도 스케줄러와 따로 돈다 — 자동화를 꺼 둔 동안에도 팔로워·조회 추이가 끊기지 않게 (2026-11-09)
  import('@/lib/services/metrics-autorun')
    .then((m) => m.startMetricsAutoCollect())
    .catch((err) => console.error('[boot] 지표 자동 수집 시작 실패', err))

  // 꺼지기 전에 하던 일을 이어서 한다 — 대기열·사진 변형·사진 검사·쿠팡 작업 (2026-11-10).
  // 서버가 다 뜬 뒤에 돌도록 조금 기다린다
  setTimeout(() => {
    import('@/lib/services/boot-resume')
      .then((m) => m.resumeAfterRestart())
      .catch((err) => console.error('[boot] 이어서 하기 실패', err))
  }, 5_000).unref?.()

  if (isSchedulerEnabled()) {
    // 잡 등록 + 부팅 직후 따라잡기(그날 계획, publishing 갇힌 글 정리)
    import('@/lib/scheduler')
      .then((m) => m.startScheduler())
      .catch((err) => console.error('[boot] 스케줄러 시작 실패', err))
  } else {
    logInfo('boot', '스케줄러 꺼짐 (설정 화면에서 켤 수 있다)')
  }
}
