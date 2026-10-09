'use client'

import { useState, useTransition, type ReactNode } from 'react'
import { Layers, Loader2, Trash2, X } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { Input } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import type { CandidateBatchView } from '@/lib/services/post-candidates'
import { discardBatchAction } from './actions'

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
  if (gone) return null

  return (
    <section aria-label={`후보 묶음 ${batch.id}`}>
      <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
        <Layers size={16} className="text-primary" aria-hidden />
        <span className="text-[15px] font-semibold">주제 {shown}개</span>
        {batch.finished ? (
          batch.failed ? <span className="text-xs text-muted-foreground">실패 {batch.failed}개</span> : null
        ) : (
          <span aria-live="polite" className="tnum inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 size={13} className="animate-spin" aria-hidden />
            만드는 중 {done}/{batch.requested}
          </span>
        )}
        <span className="ml-auto">
          <Button size="sm" variant="ghost" icon={Trash2} disabled={pending || !batch.finished} onClick={() => setDiscarding((v) => !v)}
            title={batch.finished ? '이 묶음의 글을 모두 지웁니다' : '다 만든 뒤에 지울 수 있습니다'}>
            묶음 전체 삭제
          </Button>
        </span>
      </div>
      {batch.lastError && batch.finished ? <div className="mb-2"><Alert tone="warn">{batch.lastError}</Alert></div> : null}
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
