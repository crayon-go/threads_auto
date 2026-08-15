'use client'

import { useCallback, useEffect, useState } from 'react'
import { Download, History, Inbox } from 'lucide-react'
import { Alert, Badge, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { SourceTile } from './source-preview'
import {
  pollJob,
  sendSelectedToInbox,
  type ActionResult,
  type JobSnapshot,
} from './actions'

export type JobHistoryView = {
  id: number
  status: 'queued' | 'running' | 'done' | 'failed'
  count: number
  model: string
  quality: string
  prompt: string
  sourceName: string
  error: string | null
  outputTokens: number | null
  /** 서버에서 포맷한 '3분 전' */
  when: string
}

const QUALITY_LABEL: Record<string, string> = {
  low: '저품질',
  medium: '중간',
  high: '고품질',
}

/**
 * 지난 생성 목록. 페이지를 새로 열면 방금 만든 결과가 화면에서 사라지므로,
 * 여기서 잡을 펼쳐 다시 고르고 내려받을 수 있게 한다.
 */
export function JobHistory({ jobs }: { jobs: JobHistoryView[] }) {
  const [openId, setOpenId] = useState<number | null>(null)

  return (
    <Card as="section">
      <CardTitle icon={History}>지난 생성</CardTitle>
      <ul className="flex flex-col gap-2">
        {jobs.map((job) => (
          <li
            key={job.id}
            className="rounded-[var(--radius-md)] border border-border p-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-muted-foreground">#{job.id}</span>
              {job.status === 'done' ? (
                <Badge tone="success">완료 {job.count}장</Badge>
              ) : job.status === 'failed' ? (
                <Badge tone="danger">실패</Badge>
              ) : (
                <Badge tone="warn">생성 중</Badge>
              )}
              <span className="text-xs text-muted-foreground">
                {job.model} · {QUALITY_LABEL[job.quality] ?? job.quality}
              </span>
              {job.outputTokens ? (
                <span className="tnum font-mono text-xs text-muted-foreground">
                  ${(job.outputTokens * (30 / 1_000_000)).toFixed(3)}
                </span>
              ) : null}
              <span className="ml-auto text-xs text-muted-foreground">{job.when}</span>
            </div>

            <p className="mt-1 line-clamp-2 text-[15px]">{job.prompt}</p>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
              {job.sourceName}
            </p>

            {job.status === 'failed' && job.error ? (
              <p className="mt-1 text-xs text-destructive">{job.error}</p>
            ) : null}

            {job.status === 'done' ? (
              openId === job.id ? (
                <JobResults jobId={job.id} onClose={() => setOpenId(null)} />
              ) : (
                <div className="mt-2">
                  <Button size="sm" onClick={() => setOpenId(job.id)}>
                    결과 보기
                  </Button>
                </div>
              )
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  )
}

/** 지난 잡의 결과를 열어 다시 고르고 내려받는다. 폴링은 하지 않는다 (이미 끝난 잡). */
function JobResults({ jobId, onClose }: { jobId: number; onClose: () => void }) {
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [sendResult, setSendResult] = useState<ActionResult | null>(null)
  const [sending, setSending] = useState(false)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    const snap = await pollJob(jobId).catch(() => null)
    setSnapshot(snap)
    if (snap) setSelected(new Set(snap.images.map((i) => i.id)))
    setLoading(false)
  }, [jobId])

  // 펼칠 때 한 번만 불러온다 (끝난 잡이므로 폴링하지 않는다)
  useEffect(() => {
    void load()
  }, [load])

  const ids = [...selected]

  if (loading) {
    return <p className="mt-2 text-xs text-muted-foreground">결과를 불러오는 중입니다…</p>
  }
  if (!snapshot || snapshot.images.length === 0) {
    return (
      <div className="mt-2 flex flex-col gap-2">
        <p className="text-xs text-muted-foreground">결과 파일을 찾을 수 없습니다.</p>
        <div>
          <Button size="sm" variant="ghost" onClick={onClose}>
            접기
          </Button>
        </div>
      </div>
    )
  }

  const href = `/api/studio/download?job=${snapshot.id}&e=${snapshot.download.expires}&s=${snapshot.download.token}&ids=${ids.join(',')}`

  return (
    <div className="mt-2 flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        저장 위치 <span className="font-mono">{snapshot.outDir}</span> — 첫 칸이 원본입니다.
      </p>
      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
        <SourceTile source={snapshot.source} compact />
        {snapshot.images.map((img) => {
          const on = selected.has(img.id)
          return (
            <li key={img.id}>
              <label
                className={`flex cursor-pointer flex-col overflow-hidden rounded-[var(--radius-md)] border-2 ${
                  on ? 'border-[var(--c-accent)]' : 'border-border'
                }`}
              >
                <span className="relative block aspect-square bg-muted">
                  {img.previewUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element -- 서명 URL, 크기 가변 */
                    <img
                      src={img.previewUrl}
                      alt={img.filename}
                      className="h-full w-full object-cover"
                    />
                  ) : null}
                  {img.sent ? (
                    <span className="absolute top-1 left-1">
                      <Badge tone="success" icon={Inbox}>
                        보냄
                      </Badge>
                    </span>
                  ) : null}
                </span>
                <span className="flex items-center gap-1.5 p-1.5">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() =>
                      setSelected((prev) => {
                        const next = new Set(prev)
                        if (next.has(img.id)) next.delete(img.id)
                        else next.add(img.id)
                        return next
                      })
                    }
                    aria-label={`${img.filename} 선택`}
                    className="h-4 w-4 cursor-pointer accent-[var(--c-primary)]"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]" title={img.filename}>
                    {img.filename}
                  </span>
                </span>
              </label>
            </li>
          )
        })}
      </ul>

      <div className="flex flex-wrap gap-2">
        <a
          href={ids.length ? href : undefined}
          aria-disabled={ids.length === 0}
          className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-2 text-xs font-semibold md:min-h-[32px] ${
            ids.length === 0 ? 'pointer-events-none opacity-50' : 'cursor-pointer hover:bg-muted'
          }`}
        >
          <Download size={14} aria-hidden />
          {ids.length > 1 ? `${ids.length}장 내려받기 (ZIP)` : '내려받기'}
        </a>
        <Button
          size="sm"
          icon={Inbox}
          loading={sending}
          disabled={ids.length === 0}
          onClick={async () => {
            setSending(true)
            setSendResult(await sendSelectedToInbox(ids))
            setSending(false)
            await load()
          }}
        >
          미디어로 보내기
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose}>
          접기
        </Button>
      </div>

      {sendResult ? (
        <Alert tone={sendResult.ok ? 'success' : 'danger'}>{sendResult.message}</Alert>
      ) : null}
    </div>
  )
}
