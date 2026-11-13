'use client'

/**
 * 미디어 메뉴 머리의 '사진 자동 검사' 스위치와 시각 (2026-11-13 사용자).
 * 게시글·댓글 자동화와 따로 켜고 끈다. 끄면 '사진 검사' 버튼으로만 검사한다.
 */
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { ScanSearch } from 'lucide-react'
import { Switch } from '@/components/form'
import { updateOperationAction } from '../settings/actions'

export function ScreenAuto({ on, time, next }: { on: boolean; time: string; next: string | null }) {
  const router = useRouter()
  const [enabled, setEnabled] = useState(on)
  const [at, setAt] = useState(time)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  function save(patch: { media_screen_auto?: boolean; media_screen_time?: string }, undo: () => void) {
    setMessage(null)
    startTransition(async () => {
      const r = await updateOperationAction(patch).catch(() => ({ ok: false, message: '저장 응답을 확인하지 못했습니다.' }))
      if (!r.ok) undo()
      setMessage({ ok: r.ok, text: r.message })
      if (r.ok) router.refresh()
    })
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className={`flex flex-wrap items-center gap-2 rounded-full py-1 pr-1 pl-3 text-[14px] font-semibold ring-1 ${enabled ? 'bg-green-50 text-green-800 ring-green-200' : 'bg-muted text-muted-foreground ring-border'}`}>
        <ScanSearch size={14} aria-hidden />
        사진 자동 검사
        <label className="flex items-center gap-1 font-normal">
          매일
          <input type="time" value={at} step={600} disabled={pending} aria-label="사진 자동 검사 시각"
            onChange={(e) => setAt(e.target.value)}
            onBlur={() => { if (at && at !== time) save({ media_screen_time: at }, () => setAt(time)) }}
            className="tnum h-7 rounded-md border border-border bg-card px-1.5 font-mono text-[14px] text-foreground disabled:opacity-50" />
        </label>
        <Switch label="사진 자동 검사" checked={enabled} disabled={pending}
          onChange={(next) => { setEnabled(next); save({ media_screen_auto: next }, () => setEnabled(!next)) }} />
      </div>
      {message && !message.ok ? <span role="alert" className="text-xs text-destructive">{message.text}</span>
        : enabled && next ? <span className="text-xs text-muted-foreground">다음 검사 {next}</span> : null}
    </div>
  )
}
