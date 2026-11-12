'use client'

/**
 * 운영 스위치. 예전에는 .env.local 을 고치고 서버를 재시작해야 했다.
 * 누르는 즉시 저장하고 반영한다.
 *
 * 게시글 자동화와 댓글 자동화를 따로 켠다 (2026-11-08 사용자 결정). 둘 중 하나라도 켜져 있으면 스케줄러가 돌고,
 * 각 작업은 돌 때마다 자기 스위치를 본다. Threads 모의 모드·사진 공개 방식·사진 변형 경로는
 * 운영 중에 바꿀 일이 없어 숨겼다 (2026-11-02) — 값은 DB 설정에 있고 updateOperationAction 으로 바꿀 수 있다.
 *
 * 진행 현황 패널 머리에 붙는다 (2026-11-12) — 예전엔 따로 카드가 있었고, 진행 현황의 '켜짐/꺼짐' 표시와 겹쳤다.
 */
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { MessageCircle, Send, type LucideIcon } from 'lucide-react'
import { Switch } from '@/components/form'
import { updateOperationAction, type OperationPatch } from './actions'

type Key = 'scheduler_enabled' | 'reply_scheduler_enabled'

const SWITCHES: { key: Key; label: string; icon: LucideIcon; confirm: string }[] = [
  {
    key: 'scheduler_enabled', label: '게시글 자동화', icon: Send,
    confirm: '게시글 자동화를 켜면 하루 계획·글 생성·사진 변형이 자동으로 돌고 비용이 발생합니다. 켤까요?',
  },
  {
    key: 'reply_scheduler_enabled', label: '댓글 자동화', icon: MessageCircle,
    confirm: '댓글 자동화를 켜면 주기마다 댓글을 모으고, 설정에 따라 답글 초안을 만들어 비용이 발생합니다. 켤까요?',
  },
]

export function AutomationToggles({ postsOn, repliesOn }: { postsOn: boolean; repliesOn: boolean }) {
  const router = useRouter()
  const [state, setState] = useState<Record<Key, boolean>>({ scheduler_enabled: postsOn, reply_scheduler_enabled: repliesOn })
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function toggle(key: Key, next: boolean, confirm: string) {
    if (next && !window.confirm(confirm)) return
    setState((s) => ({ ...s, [key]: next }))
    setError(null)
    startTransition(async () => {
      try {
        const r = await updateOperationAction({ [key]: next } as OperationPatch)
        if (!r.ok) { setState((s) => ({ ...s, [key]: !next })); setError(r.message) }
        else router.refresh()
      } catch {
        setState((s) => ({ ...s, [key]: !next }))
        setError('저장 응답을 확인하지 못했습니다. 새로고침해 현재 상태를 확인하세요.')
      }
    })
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {SWITCHES.map((s) => {
          const on = state[s.key]
          return (
            <span key={s.key} className={`inline-flex items-center gap-2 rounded-full py-1 pr-1 pl-3 text-[14px] font-semibold ring-1 ${on ? 'bg-green-50 text-green-800 ring-green-200' : 'bg-muted text-muted-foreground ring-border'}`}>
              <s.icon size={14} aria-hidden />
              {s.label}
              <Switch label={s.label} checked={on} disabled={pending} onChange={(next) => toggle(s.key, next, s.confirm)} />
            </span>
          )
        })}
      </div>
      {error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null}
    </div>
  )
}
