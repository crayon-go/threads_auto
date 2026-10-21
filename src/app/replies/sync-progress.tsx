'use client'

import { useState, useTransition } from 'react'
import { Button } from '@/components/button'
import { Alert, Badge, Card, CardTitle } from '@/components/ui'
import type { listReplySyncForView } from '@/lib/services/reply-sync'
import { formatSeoul } from '@/lib/time'
import { resetSyncAction, type ActionResult } from './actions'

export function SyncProgress({ rows }: { rows: ReturnType<typeof listReplySyncForView> }) {
  const [confirmation, setConfirmation] = useState<{ postId: number; revision: number } | null>(null)
  const [result, setResult] = useState<ActionResult | null>(null)
  const [pending, startTransition] = useTransition()
  const incomplete = rows.filter((row) => row.status !== 'complete')

  if (!incomplete.length && !confirmation && !result) return null

  return (
    <Card as="section">
      <CardTitle>답글 수집 진행</CardTitle>
      <p className="mb-3 text-xs text-muted-foreground">
        미완료 게시물 중 최대 30개를 표시합니다. 읽은 페이지까지 저장되어 다음 자동 확인 또는 &quot;지금 확인&quot;으로 이어서 수집합니다.
        중단된 게시물은 하루 뒤 처음부터 다시 수집합니다. 바로 다시 하려면 수집 위치를 초기화하세요. 이 화면을 여는 것만으로 API를 호출하거나 재시도하지 않습니다.
        자동 확인은 스케줄러가 실행 중일 때만 동작합니다.
      </p>
      <ul className="flex flex-col gap-2">
        {incomplete.map((row) => (
          <li key={row.postId} className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--radius-md)] border border-border p-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[15px] font-semibold">게시물 #{row.postId}</h3>
                <Badge tone={row.status === 'blocked' ? 'danger' : 'warn'}>
                  {row.status === 'blocked' ? '수집 중단' : '수집 미완료'}
                </Badge>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {row.pagesRead}페이지 읽음 · 마지막 확인 {row.lastCheckedAt ? formatSeoul(row.lastCheckedAt) : '아직 확인하지 않았습니다'}
              </p>
              {row.error ? <p className="mt-1 break-words text-xs text-destructive">{row.error}</p> : null}
            </div>
            {row.status === 'blocked' || row.error ? (
              <Button type="button" size="sm" className="transition-none" disabled={pending || confirmation !== null}
                aria-label={`게시물 #${row.postId} 수집 위치 초기화`}
                onClick={() => {
                  setResult(null)
                  setConfirmation({ postId: row.postId, revision: row.revision })
                }}>
                수집 위치 초기화
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {confirmation ? (
        <div className="mt-3" aria-busy={pending}>
          <Alert tone="warn" title={`게시물 #${confirmation.postId} 수집 위치를 초기화할까요?`}>
            <p>이미 수집된 댓글은 삭제되지 않습니다. 저장된 수집 위치만 초기화하며 지금 API를 호출하지 않습니다.</p>
            <p>다음 자동 확인 또는 &quot;지금 확인&quot;을 누를 때 처음부터 수집합니다.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button type="button" size="sm" className="transition-none" disabled={pending}
                onClick={() => startTransition(async () => {
                  try {
                    const response = await resetSyncAction(confirmation.postId, confirmation.revision)
                    setResult({ ...response, postId: confirmation.postId })
                    if (response.ok) setConfirmation(null)
                  } catch {
                    setResult({ ok: false, postId: confirmation.postId, message: '초기화 응답을 확인하지 못했습니다. 수집 상태를 새로 확인하세요. 자동으로 재시도하지 않습니다.' })
                  }
                })}>
                {pending ? '초기화 중...' : '확인, 수집 위치만 초기화'}
              </Button>
              <Button type="button" size="sm" className="transition-none" disabled={pending} onClick={() => setConfirmation(null)}>
                취소
              </Button>
            </div>
          </Alert>
        </div>
      ) : null}
      {result ? (
        <div className="mt-3">
          <Alert tone={result.ok ? 'success' : 'danger'} title={`게시물 #${result.postId}`}>
            {result.message}
            {result.ok ? <p>이미 수집된 댓글은 유지됩니다. 다음 자동 확인 또는 &quot;지금 확인&quot;으로 수집을 시작하세요.</p> : null}
          </Alert>
        </div>
      ) : null}
    </Card>
  )
}
