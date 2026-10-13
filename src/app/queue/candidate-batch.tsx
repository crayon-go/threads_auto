'use client'

import { useState, useTransition, type ReactNode } from 'react'
import { Layers, Loader2, Trash2, X } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { Input } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { useElapsed } from '@/components/use-elapsed'
import { parseDbTime } from '@/lib/time'
import type { CandidateBatchView } from '@/lib/services/post-candidates'
import { cancelCandidateBatchAction, discardBatchAction, dismissBatchErrorAction } from './actions'

/**
 * 한 번에 만든 주제 묶음. 만드는 중이면 진행을, 다 되면 안내와 '묶음 전체 삭제' 를 둔다.
 * 주제마다 스타일 글 5개가 있고, 마음에 드는 주제는 몇 개든 승인한다 (한 주제에서는 하나).
 */
export function CandidateBatch({ batch, shown, children }: { batch: CandidateBatchView; shown: number; children: ReactNode }) {
  const { notify } = useActionNotice()
  const [pending, start] = useTransition()
  const [discarding, setDiscarding] = useState(false)
  const [reason, setReason] = useState('')
  const done = batch.made + batch.failed
  const [gone, setGone] = useState(false)
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const elapsed = useElapsed(!batch.finished, batch.createdAt)
  const finishedAt = parseDbTime(batch.finishedAt)
  const createdAt = parseDbTime(batch.createdAt)
  const seconds = batch.finished && finishedAt && createdAt ? Math.max(0, Math.round((finishedAt.getTime() - createdAt.getTime()) / 1000)) : elapsed
  const duration = (value: number) => value >= 60 ? `${Math.floor(value / 60)}분 ${value % 60}초` : `${value}초`
  const stopping = cancelled || batch.cancelRequested
  const stageLabel = { queued: '준비 중', media: '첨부 확인 중', planning: '소재 기획 중', editing: '반복·편중 검토 중', writing: '본문 작성 중', completed: '완료', cancelled: '취소 완료', failed: '실패' }[batch.stage ?? 'queued']
  if (gone) return null

  return (
    <section aria-label={`후보 묶음 ${batch.id}`}>
      <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
        <Layers size={16} className="text-primary" aria-hidden />
        <span className="text-[15px] font-semibold">주제 {batch.finished ? shown : batch.requested}개</span>
        {batch.finished ? (
          <span className="text-xs text-muted-foreground">완료 {batch.made}개{batch.failed ? ` · 실패 ${batch.failed}개` : ''}{batch.cancelled ? ` · 취소 ${batch.cancelled}개` : ''}</span>
        ) : (
          <span aria-live="polite" className="tnum inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 size={13} className="animate-spin" aria-hidden />
            {stopping ? '취소 대기 · 진행 중인 작업 마무리' : stageLabel} · {done}/{batch.requested}개 처리
          </span>
        )}
        <span className="ml-auto">
          {!batch.finished ? <Button size="sm" variant="ghost" icon={X} disabled={pending || stopping} onClick={() => start(async () => {
            try {
              const result = await cancelCandidateBatchAction(batch.id)
              if (result.ok) setCancelled(true)
              notify(result)
            } catch { notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
          })}>미시작 생성 취소</Button> : null}
          <Button size="sm" variant="ghost" icon={Trash2} disabled={pending || !batch.finished} onClick={() => setDiscarding((v) => !v)}
            title={batch.finished ? '이 묶음의 글을 모두 지웁니다' : '다 만든 뒤에 지울 수 있습니다'}>
            묶음 전체 삭제
          </Button>
        </span>
      </div>
      {batch.createdAt ? <p className="mb-2 px-1 text-xs text-muted-foreground">{batch.finished ? '소요' : '경과'} {duration(seconds)}
        {!batch.finished && batch.stage === 'writing' ? ` · 현재 ${Math.max(0, (batch.started ?? 0) - done)}개 작성 중` : ''}
      </p> : null}
      {batch.usage && batch.usage.calls > 0 ? <details className="mb-2 rounded-[var(--radius-md)] border border-border px-3 py-2 text-xs">
        <summary className="cursor-pointer">AI 요청 {batch.usage.calls}회 · 누적 처리 {duration(Math.round(batch.usage.durationMs / 1000))}
          {batch.usage.failed ? ` · 오류 ${batch.usage.failed}회` : ''} · 사용량 상세</summary>
        <p className="mt-2 text-muted-foreground">입력 {batch.usage.input.toLocaleString()} · 출력 {batch.usage.output.toLocaleString()} · 캐시 읽기 {batch.usage.cacheRead.toLocaleString()} · 캐시 쓰기 {batch.usage.cacheWrite.toLocaleString()}</p>
        {batch.usage.unrecorded ? <p className="mt-1 text-muted-foreground">사용량 미확인 {batch.usage.unrecorded}회 (진행 중인 요청 포함). 미확인은 사용량 0을 뜻하지 않습니다.</p> : null}
        <p className="mt-1 text-muted-foreground">누적 처리는 동시 실행한 호출 시간의 합입니다. 금액은 모델별 실제 청구 요율을 적용해야 합니다.</p>
        <ul className="mt-2 space-y-1">
          {batch.usage.details.map(call => <li key={call.id}>
            {({ plan_post_topics: '소재 기획', edit_post_topics: '소재 편집', write_post: '본문 작성', write_post_styles: '스타일 작성', review_post_calculations: '계산 검토' } as Record<string,string>)[call.task] ?? call.task}
            {' · '}{({ running: '요청 중·응답 미확인', received: '응답 검증 중', success: '완료', invalid_output: '응답 형식 오류', http_rejection: 'API 거부', unknown: '결과 미확인', error: '오류' } as Record<string,string>)[call.status] ?? call.status}
            {call.durationMs !== null ? ` · ${duration(Math.round(call.durationMs / 1000))}` : ''}
            {call.error ? <span className="block text-muted-foreground">{call.error}</span> : null}
          </li>)}
        </ul>
      </details> : null}
      {batch.lastError && batch.finished && dismissedError !== batch.lastError ? <div className="mb-2">
        <Alert tone="warn" title="이전 생성 실패 기록">
          {batch.lastError}
          {batch.lastError.includes('review_reason') && batch.lastError.includes('200') ? (
            <p className="mt-1">검토 사유의 200자 제한으로 발생한 오류입니다. 현재는 처리 방식을 수정했습니다. 이 기록은 이전 실패 결과이며, 새 주제 생성으로 다시 요청할 수 있습니다.</p>
          ) : null}
          <div className="mt-2">
            <Button size="sm" icon={X} loading={pending} disabled={pending}
              onClick={() => start(async () => {
                const error = batch.lastError!
                try {
                  const result = await dismissBatchErrorAction(batch.id, error)
                  if (result.ok) setDismissedError(error)
                  else notify(result)
                } catch { notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
              })}>
              알림 닫기
            </Button>
          </div>
        </Alert>
      </div> : null}
      {discarding ? (
        <form className="mb-2 flex flex-wrap items-center gap-1.5 px-1" onSubmit={(e) => {
          e.preventDefault()
          // 누르는 즉시 묶음을 감춘다. 실패했을 때만 되살리고 이유를 알린다
          setGone(true)
          start(async () => {
            let r: { ok: boolean; message: string }
            try { r = await discardBatchAction(batch.id, reason) } catch { r = { ok: false, message: ACTION_NETWORK_ERROR } }
            if (!r.ok) { setGone(false); notify(r) }
          })
        }}>
          <Input aria-label="묶음 삭제 사유 (선택)" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)}
            placeholder="사유 (선택)" className="min-w-0 flex-1 basis-60" />
          <Button type="submit" size="sm" variant="destructive" icon={Trash2} loading={pending}>{reason.trim() ? '사유와 함께 삭제' : '삭제'}</Button>
          <Button type="button" size="sm" variant="ghost" icon={X} onClick={() => setDiscarding(false)}>취소</Button>
        </form>
      ) : null}
      {children}
    </section>
  )
}
