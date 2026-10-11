'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useDashboardRefresh } from '@/components/dashboard-refresh'
import { RefreshCw } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { useElapsed } from '@/components/use-elapsed'
import { useDashboardStatus } from '@/components/dashboard-status'
import { useStatusPoll } from '@/components/use-status-poll'
import type { ScanProgress } from '@/lib/services/inbox-scan'
import { scanNow } from './actions'

const PHASE = { new: '새 파일 등록', check: '등록된 사진 확인' } as const

/**
 * 'inbox 다시 스캔' 과 진행 표시. 스캔은 서버가 뒤에서 하고, 여기서는 1초마다 몇 개째인지 묻는다 —
 * 대량으로 넣었을 때 멈춘 건지 도는 건지 보여야 한다. 10분마다 도는 스캔이 돌고 있어도 같은 표시를 띄운다.
 */
export function ScanButton({ disabled, onStart }: { disabled?: boolean; onStart?: () => void }) {
  const refresh = useDashboardRefresh()
  const read = useDashboardStatus()
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [progress, setProgress] = useState<ScanProgress | null>(null)
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [starting, start] = useTransition()
  const running = Boolean(progress?.running)
  const elapsed = useElapsed(running, progress?.startedAt)

  // 화면을 열었을 때 이미 돌고 있는 스캔이 있으면 이어서 보여 준다
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    read<ScanProgress>('scan', controller.signal).then((p) => { if (alive && p.running) setProgress(p) }, () => {})
    return () => { alive = false; controller.abort() }
  }, [read])

  useStatusPoll(running, 1000, async () => {
    const p = await read<ScanProgress>('scan').catch(() => null)
    if (!mounted.current || !p) return
    setProgress(p)
    if (!p.running) {
      setResult(p.last)
      refresh()
    }
  }, false)

  const step = progress?.step
  const pct = step && step.total ? Math.round((step.done / step.total) * 100) : 0

  return (
    <>
      <Button
        type="button"
        icon={RefreshCw}
        loading={running || starting}
        disabled={disabled || running || starting}
        onClick={() => {
          setResult(null)
          onStart?.()
          start(async () => {
            try {
              const p = await scanNow()
              setProgress(p)
              if (!p.running && p.last) { setResult(p.last); refresh() }
            } catch {
              setResult({ ok: false, message: '스캔을 시작하지 못했습니다. 다시 시도하세요.' })
            }
          })
        }}
      >
        {running ? '스캔 중…' : 'inbox 다시 스캔'}
      </Button>

      {running ? (
        <div role="status" aria-live="polite" className="w-full rounded-[var(--radius-md)] border border-border bg-muted/40 p-2 text-xs">
          <p className="tnum flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold text-foreground">{step ? PHASE[step.phase] : '파일 목록 읽는 중'}</span>
            {step ? <span>{step.done} / {step.total}</span> : null}
            {step?.added ? <span className="text-muted-foreground">새로 등록 {step.added}개</span> : null}
            <span className="ml-auto text-muted-foreground">{elapsed}초</span>
          </p>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-border" aria-hidden>
            <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${pct}%` }} />
          </div>
          {step?.current ? <p className="mt-1 truncate font-mono text-muted-foreground" title={step.current}>{step.current}</p> : null}
        </div>
      ) : result ? (
        <div className="w-full">
          <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
        </div>
      ) : null}
    </>
  )
}
