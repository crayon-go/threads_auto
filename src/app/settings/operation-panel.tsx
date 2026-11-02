'use client'

/**
 * 운영 스위치. 예전에는 .env.local 을 고치고 서버를 재시작해야 했다.
 * 누르는 즉시 저장하고 반영한다.
 *
 * 화면에는 스케줄러만 둔다 (2026-11-02 사용자 결정). Threads 모의 모드·사진 공개 방식·사진 변형 경로는
 * 운영 중에 바꿀 일이 없어 숨겼다 — 값은 DB 설정(threads_mock, media_host, image_provider …)에 그대로 있고
 * updateOperationAction 으로 바꿀 수 있다.
 */
import { useState, useTransition } from 'react'
import { Power } from 'lucide-react'
import { Alert, Card } from '@/components/ui'
import { Switch } from '@/components/form'
import { updateOperationAction, type ActionResult } from './actions'

export function OperationPanel({ schedulerOn: initial }: { schedulerOn: boolean }) {
  const [on, setOn] = useState(initial)
  const [result, setResult] = useState<ActionResult | null>(null)
  const [pending, startTransition] = useTransition()

  function toggle(next: boolean) {
    if (next && !window.confirm('스케줄러를 켜면 글 생성·사진 변형이 자동으로 돌고 비용이 발생합니다. 켤까요?')) return
    setOn(next)
    startTransition(async () => {
      try {
        const r = await updateOperationAction({ scheduler_enabled: next })
        setResult(r)
        if (!r.ok) setOn(!next)
      } catch {
        setOn(!next)
        setResult({ ok: false, message: '저장 응답을 확인하지 못했습니다. 새로고침해 현재 상태를 확인하세요.' })
      }
    })
  }

  return (
    <Card as="section">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="flex items-start gap-2">
          <Power size={18} aria-hidden className="mt-[2px] shrink-0 text-primary" />
          <span>
            <span className="block text-[15px] font-semibold">스케줄러</span>
            <span className="block text-xs text-muted-foreground">
              {on ? '켜짐 · 예약·글 생성·게시·사진 준비·댓글 수집이 자동으로 돕니다' : '꺼짐 · 아무것도 자동으로 돌지 않습니다'}
            </span>
          </span>
        </span>
        <Switch label="스케줄러" checked={on} disabled={pending} onChange={toggle} />
      </div>
      {result ? <div className="mt-2"><Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert></div> : null}
    </Card>
  )
}
