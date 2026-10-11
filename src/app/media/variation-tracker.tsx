'use client'

/**
 * 변형 대기열의 진행 상황을 한 곳에서 폴링해 카드들에 나눠 준다.
 *
 * 카드마다 폴링하면 사진 수만큼 요청이 나간다 (수백 장). 그래서 라이브러리 전체를 이
 * 프로바이더로 감싸고, 카드는 컨텍스트에서 자기 사진의 작업만 꺼내 본다. 작업이 하나라도
 * 있을 때만 경량 GET으로 조회하며, 응답 후 1.5초를 기다린다. 어떤 작업이 목록에서 사라지면(끝났거나 취소됐거나)
 * router.refresh() 로 서버 컴포넌트를 다시 그려 '변형 있음' 배지와 버튼을 맞춘다.
 */
import { useDashboardRefresh } from '@/components/dashboard-refresh'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from 'react'
import { Ban, Loader2 } from 'lucide-react'
import { Button } from '@/components/button'
import { useDashboardStatus } from '@/components/dashboard-status'
import { useStatusPoll } from '@/components/use-status-poll'
import type {
  VariationJobView,
  VariationProgress,
  VariationResult,
} from '@/lib/services/variation-queue'
import { cancelAllVariationsAction } from './actions'

type Ctx = {
  jobs: Map<number, VariationJobView>
  recent: Map<number, VariationResult>
  /** 마지막 폴링 시각. 카드가 경과 초를 계산하는 기준 */
  now: number
  concurrency: number
  /** 넣기·취소 직후 바로 한 번 다시 묻는다 (다음 틱까지 기다리지 않게) */
  refresh: () => void
}

const VariationContext = createContext<Ctx | null>(null)

export function VariationTracker({
  initial,
  children,
}: {
  initial: VariationProgress
  children: ReactNode
}) {
  const refresh = useDashboardRefresh()
  const read = useDashboardStatus()
  const busy = useRef(false)
  const alive = useRef(true)
  const [progress, setProgress] = useState(initial)
  const [now, setNow] = useState(() => Date.now())
  const knownIds = useRef(new Set(initial.jobs.map((j) => j.assetId)))
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const poll = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    let p: VariationProgress | null
    try { p = await read<VariationProgress>('variation').catch(() => null) }
    finally { busy.current = false }
    if (!alive.current || !p) return
    setProgress(p)
    setNow(Date.now())
    // 알고 있던 작업 중 사라진 것이 있으면 결과(변형본 파일)가 생겼을 수 있다 → 서버를 다시 그린다
    const ids = new Set(p.jobs.map((j) => j.assetId))
    let finished = false
    for (const id of knownIds.current) if (!ids.has(id)) finished = true
    knownIds.current = ids
    if (finished) refresh()
  }, [refresh, read])

  const active = progress.jobs.length > 0
  useStatusPoll(active, 1500, poll, false)

  const value = useMemo<Ctx>(
    () => ({
      jobs: new Map(progress.jobs.map((j) => [j.assetId, j])),
      recent: new Map(progress.recent.map((r) => [r.assetId, r])),
      now,
      concurrency: progress.concurrency,
      refresh: () => void poll(),
    }),
    [progress, now, poll],
  )

  return <VariationContext.Provider value={value}>{children}</VariationContext.Provider>
}

/** 카드가 자기 사진의 변형 작업·결과를 본다. */
export function useVariationJob(assetId: number) {
  const ctx = useContext(VariationContext)
  const job = ctx?.jobs.get(assetId) ?? null
  const elapsedSec =
    job?.startedAt && ctx ? Math.max(0, Math.round((ctx.now - job.startedAt) / 1000)) : 0
  return {
    job,
    elapsedSec,
    recent: ctx?.recent.get(assetId) ?? null,
    refresh: ctx?.refresh ?? (() => {}),
  }
}

/**
 * 라이브러리 제목 줄에 붙는 요약 + '모두 취소'. 작업이 없으면 아무것도 그리지 않는다.
 */
export function VariationBar() {
  const ctx = useContext(VariationContext)
  const [pending, start] = useTransition()
  const [message, setMessage] = useState<string | null>(null)
  if (!ctx || ctx.jobs.size === 0) return null

  let running = 0
  let queued = 0
  for (const j of ctx.jobs.values()) {
    if (j.state === 'running') running++
    else queued++
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 size={13} className="animate-spin" aria-hidden />
        <span className="tnum">
          변형 중 {running}장{queued ? ` · 대기 ${queued}장` : ''} (동시 {ctx.concurrency}장까지)
        </span>
      </span>
      <Button
        size="sm"
        variant="destructive"
        icon={Ban}
        loading={pending}
        title="대기 중인 것은 빼고, 진행 중인 요청은 끊습니다. 진행 중이던 것은 이미 과금됐을 수 있습니다"
        onClick={() =>
          start(async () => {
            const r = await cancelAllVariationsAction()
            setMessage(r.message)
            ctx.refresh()
          })
        }
      >
        모두 취소
      </Button>
      {message ? <span className="text-xs text-muted-foreground">{message}</span> : null}
    </div>
  )
}
