/**
 * inbox 스캔을 요청 밖에서 돌리고 진행을 알려 준다.
 *
 * 버튼이 스캔 끝까지 기다리면 대량으로 넣었을 때 "스캔 중..." 만 떠서 멈춘 건지 알 수 없었다.
 * 버튼은 시작만 하고, 화면은 scanProgress() 를 물어 몇 개째인지와 지금 보는 파일을 보여 준다.
 * 10분마다 도는 스캔 잡도 같은 실행을 쓴다 — 두 스캔이 같은 파일을 동시에 등록하지 않게.
 */
import { logError } from '@/lib/activity-log'
import { inBackground } from '@/lib/services/background-work'
import { trackMenuWork } from './menu-work'
import type { ScanResult, ScanStep } from '@/lib/services/media-manager'

export type ScanProgress = {
  running: boolean
  step: ScanStep | null
  startedAt: string | null
  /** 마지막 스캔 결과 — 화면이 끝난 것을 알아채고 한 번 보여 준다 */
  last: { ok: boolean; message: string; finishedAt: string } | null
}

let current: Promise<ScanResult> | null = null
const state: ScanProgress = { running: false, step: null, startedAt: null, last: null }

export function scanMessage(r: ScanResult): { ok: boolean; message: string } {
  const rejected = r.rejected.length ? ` 게시 불가 ${r.rejected.length}개 — ${r.rejected[0].reason}` : ''
  const errors = r.errors?.length ? ` 확인 실패 ${r.errors.length}건 — ${r.errors[0]}` : ''
  if (r.added === 0 && r.missing === 0 && r.rejected.length === 0 && !errors) {
    const skipped = r.skipped.length ? ` (지원하지 않는 파일 ${r.skipped.length}개는 건너뜀)` : ''
    return { ok: true, message: `새로 추가된 파일이 없습니다.${skipped}` }
  }
  const parts = [r.added ? `신규 ${r.added}개` : '', r.missing ? `사라짐 ${r.missing}개` : '']
  return { ok: r.rejected.length === 0 && !errors, message: `스캔 완료${parts.some(Boolean) ? ` — ${parts.filter(Boolean).join(', ')}.` : '.'}${rejected}${errors}` }
}

/** 스캔을 돌린다. 이미 돌고 있으면 그 실행을 돌려준다. */
export function runScan(): Promise<ScanResult> {
  current ??= trackMenuWork('scan', async () => {
    state.running = true
    state.step = null
    state.startedAt = new Date().toISOString()
    try {
      const { scanInbox } = await import('@/lib/services/media-manager')
      const r = await scanInbox((step) => { state.step = step })
      // 변형본이 생긴 사진의 원본·변형본을 origin·generated 하위 폴더로 — 글에 붙은 것은 올라간 뒤 다음 스캔에서
      const { organizeMediaFolders } = await import('@/lib/services/media-folders')
      await organizeMediaFolders().catch((error) => logError('media', '사진 폴더 정리에 실패했습니다', { error }))
      state.last = { ...scanMessage(r), finishedAt: new Date().toISOString() }
      return r
    } catch (e) {
      state.last = { ok: false, message: `스캔하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, finishedAt: new Date().toISOString() }
      throw e
    } finally {
      state.running = false
      current = null
    }
  })
  return current
}

/** 버튼용 — 시작만 하고 바로 돌아온다. */
export function startScan(): ScanProgress {
  // 바로 시작해야 돌려주는 상태가 '스캔 중' 이다 (after 로 미루면 응답 뒤에야 시작한다)
  const run = runScan()
  inBackground(() => run.then(() => {}, () => {}))
  return scanProgress()
}

export function scanProgress(): ScanProgress {
  return { ...state, step: state.step ? { ...state.step } : null, last: state.last ? { ...state.last } : null }
}
