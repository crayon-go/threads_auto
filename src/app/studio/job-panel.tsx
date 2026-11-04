'use client'

import { useEffect, useRef, useState } from 'react'
import { Download, Inbox } from 'lucide-react'
import { Alert, Badge } from '@/components/ui'
import { Button } from '@/components/button'
import { parseDbTime } from '@/lib/time'
import { ImageComparison, SourceTile } from './source-preview'
import { retryGeneration, sendSelectedToInbox, type ActionResult } from './actions'
import type { JobSnapshot } from '@/lib/services/studio-snapshot'
import { useStudioJobStatus } from '@/components/use-studio-status'

export const POLL_MS = 3000
export const QUALITY_LABEL: Record<string, string> = { low: '저품질', medium: '중간', high: '고품질' }

export function isActive(status: string) {
  return status === 'queued' || status === 'running'
}

export function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}초`
  const minutes = Math.floor(sec / 60)
  return sec % 60 ? `${minutes}분 ${sec % 60}초` : `${minutes}분`
}

export function elapsedSeconds(job: Pick<JobSnapshot, 'createdAt' | 'startedAt' | 'finishedAt'>, now: number): number | null {
  const start = parseDbTime(job.startedAt ?? job.createdAt)?.getTime()
  const end = job.finishedAt ? parseDbTime(job.finishedAt)?.getTime() : now
  return start === undefined || end === undefined ? null : Math.max(0, Math.floor((end - start) / 1000))
}

export function selectedImageIds(images: JobSnapshot['images'], selected: Set<number> | null, unsentOnly = false) {
  return images.filter((image) => (selected ? selected.has(image.id) : !image.sent) && (!unsentOnly || !image.sent)).map((image) => image.id)
}

/** Mount with key={jobId}; a new job must never inherit selections or in-flight responses. */
export function JobPanel({ jobId, initialSnapshot, onSnapshots, onCreated }: {
  jobId: number
  initialSnapshot?: JobSnapshot
  onSnapshots: (snapshots: JobSnapshot[]) => void
  onCreated: (jobId: number) => void
}) {
  const readStatus = useStudioJobStatus()
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(initialSnapshot ?? null)
  const [selected, setSelected] = useState<Set<number> | null>(null)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [loading, setLoading] = useState(!initialSnapshot)
  const [revision, setRevision] = useState(0)
  const [feedback, setFeedback] = useState<ActionResult | null>(null)
  const [operation, setOperation] = useState<'send' | 'retry' | null>(null)
  const [confirmRetry, setConfirmRetry] = useState(false)
  const [compareId, setCompareId] = useState<number | null>(null)
  const [now, setNow] = useState<number | null>(null)
  const alive = useRef(false)
  const busy = useRef(false)
  const confirmedSent = useRef(new Set<number>())

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let errors = 0
    const tick = async () => {
      try {
        const response = await readStatus(jobId)
        if (cancelled) return
        setLoading(false)
        if (!response) {
          setLookupError('작업을 찾을 수 없습니다. 삭제되었을 수 있습니다.')
          return
        }
        const next = { ...response, images: response.images.map((image) => ({ ...image, sent: image.sent || confirmedSent.current.has(image.id) })) }
        setSnapshot(next)
        setSelected((previous) => previous ?? (next.images.length ? new Set(selectedImageIds(next.images, null)) : null))
        setLookupError(null)
        onSnapshots([next])
        errors = 0
        if (!isActive(next.status)) return
      } catch {
        if (cancelled) return
        errors++
        setLoading(false)
        setLookupError(errors >= 3 ? '조회 실패 · 자동 조회를 멈췄습니다. 다시 조회해 주세요.' : `조회 실패 · 잠시 후 다시 확인합니다 (${errors}/3).`)
        if (errors >= 3) return
      }
      timer = setTimeout(tick, POLL_MS * Math.max(1, errors))
    }
    setLoading(true)
    void tick()
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [jobId, revision, onSnapshots, readStatus])

  const active = snapshot ? isActive(snapshot.status) : false
  useEffect(() => {
    if (!active || lookupError) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active, lookupError])

  const ids = selectedImageIds(snapshot?.images ?? [], selected)
  const unsentIds = selectedImageIds(snapshot?.images ?? [], selected, true)
  const elapsed = snapshot && now !== null ? elapsedSeconds(snapshot, now) : null
  const compareIndex = snapshot?.images.findIndex((image) => image.id === compareId) ?? -1
  const comparison = compareIndex >= 0 ? snapshot?.images[compareIndex] : null
  const href = snapshot && ids.length ? `/api/studio/download?job=${snapshot.id}&e=${snapshot.download.expires}&s=${snapshot.download.token}&ids=${ids.join(',')}` : undefined

  async function send() {
    if (busy.current || !unsentIds.length || snapshot?.status !== 'done') return
    busy.current = true
    setOperation('send')
    setFeedback(null)
    try {
      const result = await sendSelectedToInbox(unsentIds)
      if (!alive.current) return
      const sent = result.sentIds ?? (result.ok ? unsentIds.filter((id) => !result.failedIds?.includes(id)) : [])
      sent.forEach((id) => confirmedSent.current.add(id))
      setSnapshot((previous) => previous ? { ...previous, images: previous.images.map((image) => ({ ...image, sent: image.sent || confirmedSent.current.has(image.id) })) } : previous)
      setFeedback(result)
      // Refresh sent flags/signatures without resetting the user's selection, even when it is empty.
      setRevision((value) => value + 1)
    } catch {
      if (alive.current) setFeedback({ ok: false, message: '전송 응답을 확인하지 못했습니다. 다시 보내도 이미 보낸 이미지는 중복 추가하지 않습니다.' })
    } finally {
      busy.current = false
      if (alive.current) setOperation(null)
    }
  }

  async function retry() {
    if (busy.current) return
    busy.current = true
    setOperation('retry')
    setFeedback(null)
    try {
      const result = await retryGeneration(jobId)
      if (!alive.current) return
      setFeedback(result)
      if (result.ok && result.jobId) {
        setConfirmRetry(false)
        onCreated(result.jobId)
      } else if (result.ok) {
        setFeedback({ ok: false, message: '재시도 작업 번호를 확인하지 못했습니다. 다시 확인하면 같은 재시도 작업을 찾습니다.' })
      }
    } catch {
      if (alive.current) setFeedback({ ok: false, message: '재시도 응답을 확인하지 못했습니다. 다시 누르면 같은 재시도 작업을 확인합니다.' })
    } finally {
      busy.current = false
      if (alive.current) setOperation(null)
    }
  }

  return (
    <section aria-label={`생성 #${jobId} 상세`} className="flex flex-col gap-2 rounded-[var(--radius-lg)] border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-semibold">생성 #{jobId}</span>
        {lookupError ? <Badge tone="warn">조회 실패 · 상태 미확인</Badge> : !snapshot ? <Badge tone="neutral">조회 중</Badge> : snapshot.status === 'done' ? (
          <Badge tone="success">완료 {snapshot.images.length}장</Badge>
        ) : snapshot.status === 'failed' ? <Badge tone="danger">생성 실패</Badge> : (
          <Badge tone="warn">{snapshot.status === 'queued' ? '대기 중' : '생성 중'}{elapsed !== null ? ` · ${formatDuration(elapsed)} 경과` : ''}</Badge>
        )}
        {snapshot?.outputTokens != null ? <span className="tnum font-mono text-xs text-muted-foreground">출력 {snapshot.outputTokens.toLocaleString()} 토큰 · 요금은 Azure 사용량에서 확인</span> : null}
        <Button type="button" size="sm" variant="ghost" disabled={loading || operation !== null} onClick={() => setRevision((value) => value + 1)} className="ml-auto !transition-none">
          {loading ? '조회 중' : '다시 조회'}
        </Button>
      </div>
      {lookupError ? <Alert tone="warn">{lookupError}{snapshot ? ' 아래는 마지막으로 확인한 내용입니다.' : ''}</Alert> : null}
      {active && !lookupError ? <p className="text-xs text-muted-foreground">이 페이지를 닫아도 진행됩니다. 돌아오면 지난 생성에서 확인할 수 있습니다.</p> : null}
      {snapshot ? <>
        <p className="text-xs text-muted-foreground">{snapshot.model} · {QUALITY_LABEL[snapshot.quality] ?? snapshot.quality} · 요청 {snapshot.count}장{snapshot.retryOf !== null ? ` · 생성 #${snapshot.retryOf}의 재시도` : ''}</p>
        <p className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-[15px]">{snapshot.prompt}</p>
        {snapshot.status === 'failed' ? <Alert tone="danger">{snapshot.error || '생성을 완료하지 못했습니다.'}</Alert> : null}
        {snapshot.images.length > 0 && snapshot.images.length < snapshot.count && !active ? <Alert tone="warn">요청 {snapshot.count}장 중 {snapshot.images.length}장이 저장되었습니다. {snapshot.status === 'done' ? '저장된 결과는 내려받거나 보낼 수 있습니다.' : '저장된 결과는 내려받을 수 있지만, 실패한 생성의 이미지는 미디어로 보낼 수 없습니다.'}</Alert> : null}
        <p className="text-xs text-muted-foreground">이미지를 누르면 원본과 크게 비교합니다. 원본은 게시용 선택 대상이 아닙니다.</p>
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          <SourceTile source={snapshot.source} />
          {snapshot.images.map((image, index) => (
            <li key={image.id} className={`overflow-hidden rounded-[var(--radius-md)] border-2 ${ids.includes(image.id) ? 'border-[var(--c-accent)]' : 'border-border'}`}>
              <button type="button" aria-label={`결과 ${index + 1} 크게 비교`} onClick={() => setCompareId(image.id)} className="relative block aspect-square w-full cursor-zoom-in bg-muted">
                {image.previewUrl ? (
                  /* eslint-disable-next-line @next/next/no-img-element -- Signed image URL. */
                  <img src={image.previewUrl} alt={`결과 ${index + 1}`} className="h-full w-full object-contain" />
                ) : <span className="text-xs text-muted-foreground">미리보기가 없습니다</span>}
                {image.sent ? <span className="absolute top-1.5 left-1.5"><Badge tone="success" icon={Inbox}>미디어로 보냄</Badge></span> : null}
              </button>
              <label className="flex cursor-pointer items-center gap-2 p-2 text-xs">
                <input type="checkbox" checked={ids.includes(image.id)} disabled={operation !== null} onChange={() => setSelected((previous) => {
                  const next = new Set(previous ?? ids)
                  if (next.has(image.id)) next.delete(image.id)
                  else next.add(image.id)
                  return next
                })} className="h-4 w-4 accent-[var(--c-primary)]" />
                결과 {index + 1} 선택
              </label>
            </li>
          ))}
        </ul>
        {!active && snapshot.images.length === 0 ? <p className="text-xs text-muted-foreground">저장된 결과 이미지가 없습니다.</p> : null}
        {snapshot.images.length ? <>
          <p className="break-all text-xs text-muted-foreground">저장 위치 <span className="font-mono">{snapshot.outDir}</span></p>
          <div className="flex flex-wrap items-center gap-2">
            <a href={href} aria-disabled={!ids.length} tabIndex={ids.length ? 0 : -1} className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-3 text-xs font-semibold ${ids.length ? 'hover:bg-muted' : 'pointer-events-none opacity-50'}`}>
              <Download size={14} aria-hidden />{ids.length > 1 ? `${ids.length}장 내려받기 (ZIP)` : '내려받기'}
            </a>
            <Button type="button" icon={Inbox} disabled={snapshot.status !== 'done' || !unsentIds.length || operation !== null || loading} onClick={send} className="!transition-none">
              {operation === 'send' ? '보내는 중' : `미디어로 보내기${unsentIds.length ? ` (${unsentIds.length}장)` : ''}`}
            </Button>
            <Button type="button" variant="ghost" disabled={operation !== null} onClick={() => setSelected(ids.length === snapshot.images.length ? new Set() : new Set(snapshot.images.map((image) => image.id)))} className="!transition-none">
              {ids.length === snapshot.images.length ? '선택 해제' : '전체 선택'}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{snapshot.status !== 'done' ? '완료된 생성의 이미지만 미디어로 보낼 수 있습니다. 저장된 결과를 선택하면 내려받을 수 있습니다.' : ids.length === 0 ? snapshot.images.every((image) => image.sent) ? '모든 이미지를 이미 미디어로 보냈습니다. 선택하면 다시 내려받을 수 있습니다.' : '내려받거나 보낼 결과를 선택하세요.' : unsentIds.length === 0 ? '선택한 이미지는 이미 미디어로 보냈습니다. 다시 내려받을 수 있습니다.' : `선택 ${ids.length}장 중 미전송 ${unsentIds.length}장만 보냅니다. 이미 보낸 이미지는 중복 추가하지 않습니다.`}</p>
        </> : null}
        {snapshot.status === 'failed' ? snapshot.canRetry ? <div className="flex flex-wrap items-center gap-2">
          {confirmRetry ? <>
            <Alert tone="warn">이전 요청도 과금되었을 수 있습니다. 같은 원본과 설정으로 새 유료 생성 요청을 보냅니다.</Alert>
            <Button type="button" disabled={operation !== null || loading} onClick={retry} className="!transition-none">{operation === 'retry' ? '재시도 확인 중' : '이전 요청 과금 가능, 다시 생성'}</Button>
            <Button type="button" variant="ghost" disabled={operation !== null} onClick={() => setConfirmRetry(false)} className="!transition-none">취소</Button>
          </> : <Button type="button" disabled={operation !== null} onClick={() => setConfirmRetry(true)} className="!transition-none">다시 생성...</Button>}
        </div> : <p className="text-xs text-muted-foreground">이 작업은 다시 생성할 수 없습니다. 원본과 설정을 확인해 새 요청을 만드세요.</p> : null}
      </> : null}
      <div aria-live="polite">{feedback ? <Alert tone={feedback.ok ? 'success' : 'danger'}>{feedback.message}</Alert> : null}</div>
      {snapshot && comparison ? <ImageComparison source={snapshot.source} result={{ ...comparison, label: `결과 ${compareIndex + 1}` }} onClose={() => setCompareId(null)} /> : null}
    </section>
  )
}
