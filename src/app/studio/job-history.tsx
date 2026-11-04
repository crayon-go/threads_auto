'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useDashboardRefresh } from '@/components/dashboard-refresh'
import { History, Trash2, Wand2 } from 'lucide-react'
import { Alert, Badge, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { JobPanel, POLL_MS, QUALITY_LABEL, isActive } from './job-panel'
import { StudioForm, type ModelOption } from './studio-form'
import { deleteJobAction, type ActionResult } from './actions'
import type { JobSnapshot } from '@/lib/services/studio-snapshot'
import { useStudioStatus } from '@/components/use-studio-status'

export type JobHistoryView = {
  id: number
  status: JobSnapshot['status']
  count: number
  imageCount: number
  model: string
  quality: string
  prompt: string
  sourceName: string
  error: string | null
  outputTokens: number | null
  when: string
}

/** Keep current/history identity in one place, so each job has at most one expanded panel. */
export function StudioWorkspace({ models, disabled, jobs }: { models: ModelOption[]; disabled: boolean; jobs: JobHistoryView[] }) {
  const refreshDashboard = useDashboardRefresh()
  const [currentId, setCurrentId] = useState<number | null>(null)
  const [snapshots, setSnapshots] = useState<Record<number, JobSnapshot>>({})
  const watched = useRef(new Set(jobs.filter((job) => isActive(job.status)).map((job) => job.id)))
  const refreshed = useRef(new Set<number>())
  useEffect(() => {
    for (const job of jobs) if (isActive(job.status) && !refreshed.current.has(job.id)) watched.current.add(job.id)
  }, [jobs])

  const onSnapshots = useCallback((next: JobSnapshot[]) => {
    setSnapshots((previous) => {
      const updated = { ...previous }
      for (const snapshot of next) updated[snapshot.id] = snapshot
      return updated
    })
    let refresh = false
    for (const snapshot of next) {
      if (isActive(snapshot.status)) watched.current.add(snapshot.id)
      else if (watched.current.delete(snapshot.id) && !refreshed.current.has(snapshot.id)) {
        refreshed.current.add(snapshot.id)
        refresh = true
      }
    }
    if (refresh) refreshDashboard()
  }, [refreshDashboard])

  const onCreated = useCallback((id: number) => {
    watched.current.add(id)
    setCurrentId(id)
    // start/retry actions already revalidate /studio and return its updated server tree.
  }, [])

  return <>
    <Card as="section">
      <CardTitle icon={Wand2}>새로 생성</CardTitle>
      <StudioForm models={models} disabled={disabled} onCreated={onCreated} />
      {currentId !== null ? <div className="mt-3">
        <JobPanel key={currentId} jobId={currentId} initialSnapshot={snapshots[currentId]} onSnapshots={onSnapshots} onCreated={onCreated} />
      </div> : null}
    </Card>
    <JobHistory jobs={jobs} snapshots={snapshots} currentId={currentId} onSnapshots={onSnapshots} onCreated={onCreated} onDeleted={(id) => {
      if (id === currentId) setCurrentId(null)
      // deleteJobAction already revalidates /studio.
    }} />
  </>
}

export function JobHistory({ jobs, snapshots, currentId, onSnapshots, onCreated, onDeleted }: {
  jobs: JobHistoryView[]
  snapshots: Record<number, JobSnapshot>
  currentId: number | null
  onSnapshots: (snapshots: JobSnapshot[]) => void
  onCreated: (id: number) => void
  onDeleted: (id: number) => void
}) {
  const refreshDashboard = useDashboardRefresh()
  const [openId, setOpenId] = useState<number | null>(null)
  const readStatus = useStudioStatus()
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  // Keep confirmed absences across refreshes: late server props are not proof of existence.
  const [missingIds, setMissingIds] = useState<Set<number>>(new Set())
  const visibleJobs = jobs.filter((job) => !missingIds.has(job.id))
  // Expanded panels own their polling. Collapsed active jobs share one bounded batch request.
  const activeIds = visibleJobs.filter((job) => job.id !== currentId && job.id !== openId && isActive(snapshots[job.id]?.status ?? job.status)).slice(0, 20).map((job) => job.id).join(',')

  useEffect(() => {
    if (!activeIds) { setLookupError(null); setRefreshing(false); return }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let errors = 0
    const ids = activeIds.split(',').map(Number)
    const tick = async () => {
      setRefreshing(true)
      try {
        const next = await readStatus(ids)
        if (cancelled) return
        onSnapshots(next)
        setRefreshing(false)
        const missing = ids.filter((id) => !next.some((snapshot) => snapshot.id === id))
        if (missing.length) {
          setMissingIds((previous) => new Set([...previous, ...missing]))
          refreshDashboard()
        }
        setLookupError(null)
        errors = 0
        if (!next.some((snapshot) => isActive(snapshot.status))) return
      } catch {
        if (cancelled) return
        errors++
        setRefreshing(false)
        setLookupError(errors >= 3 ? '조회 실패 · 자동 조회를 멈췄습니다. 다시 조회해 주세요.' : `조회 실패 · 잠시 후 다시 확인합니다 (${errors}/3).`)
        if (errors >= 3) return
      }
      timer = setTimeout(tick, POLL_MS * Math.max(1, errors))
    }
    setLookupError(null)
    // Wait one interval on return; opening a job meanwhile cancels its batch membership.
    timer = setTimeout(tick, revision ? 0 : POLL_MS)
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [activeIds, revision, onSnapshots, refreshDashboard, readStatus])

  return (
    <Card as="section">
      <CardTitle icon={History}>지난 생성</CardTitle>
      <p className="mb-2 text-xs text-muted-foreground">최근 20개 작업. 진행 중인 작업만 3초마다 확인합니다.</p>
      {lookupError ? <div className="mb-2 flex items-center gap-2">
        <Alert tone="warn">{lookupError} 작업 상태는 마지막 조회 기준입니다.</Alert>
        <Button type="button" size="sm" disabled={refreshing} onClick={() => setRevision((value) => value + 1)} className="!transition-none">{refreshing ? '조회 중' : '다시 조회'}</Button>
      </div> : null}
      {visibleJobs.length === 0 ? <p className="text-xs text-muted-foreground">표시할 생성 작업이 없습니다.</p> : null}
      <ul className="flex flex-col gap-2">
        {visibleJobs.map((job) => <JobItem
          key={job.id} job={job} snapshot={snapshots[job.id]} open={openId === job.id && currentId !== job.id}
          current={currentId === job.id} lookupFailed={Boolean(lookupError) && activeIds.split(',').includes(String(job.id))}
          onToggle={() => setOpenId((previous) => previous === job.id ? null : job.id)}
          onSnapshots={onSnapshots} onCreated={onCreated} onDeleted={onDeleted}
        />)}
      </ul>
    </Card>
  )
}

function JobItem({ job, snapshot, open, current, lookupFailed, onToggle, onSnapshots, onCreated, onDeleted }: {
  job: JobHistoryView
  snapshot?: JobSnapshot
  open: boolean
  current: boolean
  lookupFailed: boolean
  onToggle: () => void
  onSnapshots: (snapshots: JobSnapshot[]) => void
  onCreated: (id: number) => void
  onDeleted: (id: number) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [result, setResult] = useState<ActionResult | null>(null)
  const busy = useRef(false)
  const alive = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const status = snapshot?.status ?? job.status
  const outputTokens = snapshot?.outputTokens ?? job.outputTokens
  const deletable = !isActive(status)

  async function remove() {
    if (busy.current) return
    busy.current = true
    setDeleting(true)
    setResult(null)
    try {
      const next = await deleteJobAction(job.id)
      if (!alive.current) return
      if (next.ok) { setDeleted(true); onDeleted(job.id) }
      else setResult(next)
    } catch {
      if (alive.current) setResult({ ok: false, message: '삭제 응답을 확인하지 못했습니다. 목록을 유지합니다. 다시 확인해 주세요.' })
    } finally {
      busy.current = false
      if (alive.current) { setDeleting(false); setConfirming(false) }
    }
  }

  if (deleted) return null
  return (
    <li className="rounded-[var(--radius-md)] border border-border p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-muted-foreground">#{job.id}</span>
        {lookupFailed ? <Badge tone="warn">조회 실패 · 상태 미확인</Badge> : status === 'done' ? <Badge tone="success">완료 {snapshot?.images.length ?? job.imageCount}장</Badge> : status === 'failed' ? <Badge tone="danger">생성 실패</Badge> : <Badge tone="warn">{status === 'queued' ? '대기 중' : '생성 중'}</Badge>}
        <span className="text-xs text-muted-foreground">{job.model} · {QUALITY_LABEL[job.quality] ?? job.quality}</span>
        {outputTokens !== null ? <span className="tnum font-mono text-xs text-muted-foreground">출력 {outputTokens.toLocaleString()} 토큰 · 요금은 Azure 사용량에서 확인</span> : null}
        <span className="ml-auto text-xs text-muted-foreground">{job.when}</span>
      </div>
      <p className="mt-1 line-clamp-2 text-[15px]">{job.prompt}</p>
      <p className="mt-0.5 text-xs text-muted-foreground" title={job.sourceName}>원본 이미지 · 요청 {job.count}장</p>
      {status === 'failed' && (snapshot?.error ?? job.error) ? <p className="mt-1 text-xs text-destructive">{snapshot?.error ?? job.error}</p> : null}
      {open ? <div className="mt-2"><JobPanel key={job.id} jobId={job.id} initialSnapshot={snapshot} onSnapshots={onSnapshots} onCreated={onCreated} /></div> : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {current ? <span className="text-xs text-muted-foreground">위에서 이 작업을 보고 있습니다.</span> : <Button type="button" size="sm" onClick={onToggle} disabled={deleting} aria-expanded={open} className="!transition-none">{open ? '접기' : status === 'done' ? '결과 보기' : '상세 보기'}</Button>}
        {deletable ? confirming ? <>
          <Button type="button" size="sm" variant="destructive" icon={Trash2} disabled={deleting} onClick={remove} className="!transition-none">{deleting ? '삭제 중' : '정말 삭제'}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={deleting} onClick={() => setConfirming(false)} className="!transition-none">취소</Button>
          <span className="text-xs text-muted-foreground">이미지 파일과 업로드 원본까지 지웁니다. 되돌릴 수 없습니다.</span>
        </> : <Button type="button" size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirming(true)} className="!transition-none">삭제</Button> : null}
      </div>
      <div aria-live="polite">{result ? <Alert tone="danger">{result.message}</Alert> : null}</div>
    </li>
  )
}
