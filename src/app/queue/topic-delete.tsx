'use client'

import { useRef, useState, useTransition } from 'react'
import { Trash2, X } from 'lucide-react'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { discardTopicAction } from './actions'

/** 주제 머리의 '주제 삭제' — 스타일 5개를 한 번에 지운다. 사유는 선택이다. */
export function TopicDelete({ topicGroup, disabled }: { topicGroup: number; disabled: boolean }) {
  const { notify } = useActionNotice()
  const [pending, start] = useTransition()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const self = useRef<HTMLSpanElement>(null)

  // 누르는 즉시 주제 묶음을 감춘다 — 서버가 큐를 다시 그리는 동안 기다리지 않게. 실패하면 되살리고 이유만 알린다
  const send = () => {
    const topic = self.current?.closest('li')
    if (topic) topic.hidden = true
    start(async () => {
      let r: { ok: boolean; message: string }
      try { r = await discardTopicAction(topicGroup, reason) } catch { r = { ok: false, message: ACTION_NETWORK_ERROR } }
      if (!r.ok) {
        if (topic) topic.hidden = false
        notify(r)
      }
    })
  }
  const btn = 'inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-[var(--radius-md)] px-2 text-xs font-semibold transition-colors duration-[180ms] disabled:cursor-not-allowed disabled:opacity-50 md:min-h-[30px]'

  if (!open) {
    return (
      <span ref={self} className="ml-auto">
      <button type="button" disabled={disabled || pending} onClick={() => setOpen(true)}
        className={`${btn} border border-white/60 text-white hover:bg-white/20`} title="이 주제의 글을 모두 지웁니다">
        <Trash2 size={14} aria-hidden />
        주제 삭제
      </button>
      </span>
    )
  }
  return (
    <span ref={self} className="ml-auto">
    <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); send() }}>
      <input aria-label="주제 삭제 사유 (선택)" autoFocus value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false) }} placeholder="사유 (선택)"
        className="min-h-[44px] w-48 rounded-[var(--radius-md)] border border-white/60 bg-white px-2 text-xs text-foreground md:min-h-[30px]" />
      <button type="submit" disabled={pending} className={`${btn} bg-white text-[var(--c-destructive)] hover:bg-white/90`}>
        <Trash2 size={14} aria-hidden />
        {reason.trim() ? '사유와 함께 삭제' : '삭제'}
      </button>
      <button type="button" aria-label="취소" onClick={() => setOpen(false)} className={`${btn} text-white hover:bg-white/20`}>
        <X size={14} aria-hidden />
      </button>
    </form>
    </span>
  )
}
