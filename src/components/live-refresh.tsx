'use client'

import { useEffect, useRef, useTransition } from 'react'
import { useDashboardRefresh } from './dashboard-refresh'
import { useDashboardStatus } from './dashboard-status'
import { useStatusPoll } from './use-status-poll'

/**
 * 게시·초안 처리 중에는 변경 여부만 조회하고, 데이터 변경·작업 종료 때 화면을 다시 그린다.
 * 다시 그려도 입력 중인 글(클라이언트 상태)은 그대로다.
 */
export function LiveRefresh({ active, revision, intervalMs = 3000 }: { active: boolean; revision: string; intervalMs?: number }) {
  const refresh = useDashboardRefresh()
  const read = useDashboardStatus()
  const known = useRef(revision)
  const alive = useRef(true)
  const [pending, startTransition] = useTransition()
  useEffect(() => {
    known.current = revision
  }, [revision])
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useStatusPoll(active && !pending, intervalMs, async () => {
    const status = await read<{ active: boolean; revision: string }>('background')
    if (!alive.current || !status) return
    if (status.revision !== known.current || !status.active) {
      known.current = status.revision
      startTransition(refresh)
    }
  }, false)
  return null
}
