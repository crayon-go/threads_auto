'use client'

import { useEffect, useState } from 'react'
import { Loader2, Send, X } from 'lucide-react'
import type { PublishEta } from '@/lib/services/background-work'

/**
 * 게시 대기 중인 글의 버튼. 다음 차례는 남은 시간을 1초씩 센다 (3:12 → 3:11 …) — '진행 중' 만 보이면 도는 건지
 * 멈춘 건지 알 수 없다. 0 이 되면 바로 '게시 중' 이다 (서버도 그 시각에 올린다). 그 뒤에 밀린 것은 시각 대신
 * 앞에 몇 개가 있는지만 보여 준다. 마우스를 올리면 '게시 취소' 로 바뀌고 누르면 대기에서 뺀다.
 * 이미 올리는 중이면 취소할 수 없다.
 */
export function PublishCountdown({ eta, busy, onCancel }: { eta: PublishEta; busy: boolean; onCancel: () => void }) {
  const counting = eta.exact && !eta.started && Boolean(eta.at)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!counting) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [counting, eta.at])

  const left = counting ? Math.max(0, Math.ceil((Date.parse(eta.at!) - now) / 1000)) : 0
  const sending = eta.started || (counting && left === 0)
  const label = sending ? '게시 중…'
    : counting ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 뒤 게시`
      : `게시 대기 (앞에 ${eta.ahead}개)`
  const base = 'group/cd inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[var(--radius-md)] px-2 text-xs font-semibold whitespace-nowrap transition-colors duration-[180ms] md:min-h-[32px] tnum'

  if (sending) {
    return (
      <span role="status" className={`${base} border border-border bg-muted text-muted-foreground`} title="Threads 로 올리는 중이라 취소할 수 없습니다">
        <Loader2 size={14} className="animate-spin" aria-hidden />
        {label}
      </span>
    )
  }
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onCancel}
      aria-label={`${label} — 누르면 게시를 취소합니다`}
      title={counting ? '답글 사이 3~5분 쉬었다가 올립니다. 누르면 게시를 취소하고 승인 대기로 돌립니다' : '앞의 글이 올라간 뒤 차례가 옵니다. 누르면 게시를 취소하고 승인 대기로 돌립니다'}
      className={`${base} cursor-pointer border border-[var(--status-pending)] text-[var(--status-pending)] hover:border-[var(--c-destructive)] hover:bg-[var(--c-destructive)] hover:text-white disabled:cursor-not-allowed disabled:opacity-50`}
    >
      <span className="inline-flex items-center gap-1.5 group-hover/cd:hidden">
        <Send size={14} aria-hidden />
        {label}
      </span>
      <span className="hidden items-center gap-1.5 group-hover/cd:inline-flex">
        <X size={14} aria-hidden />
        게시 취소
      </span>
    </button>
  )
}
