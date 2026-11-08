'use client'

/**
 * 운영 스위치. 예전에는 .env.local 을 고치고 서버를 재시작해야 했다.
 * 누르는 즉시 저장하고 반영한다.
 *
 * 게시글 자동화와 댓글 자동화를 따로 켠다 (2026-11-08 사용자 결정). 둘 중 하나라도 켜져 있으면 스케줄러가 돌고,
 * 각 작업은 돌 때마다 자기 스위치를 본다. Threads 모의 모드·사진 공개 방식·사진 변형 경로는
 * 운영 중에 바꿀 일이 없어 숨겼다 (2026-11-02) — 값은 DB 설정에 있고 updateOperationAction 으로 바꿀 수 있다.
 */
import { useState, useTransition } from 'react'
import { MessageCircle, Send, type LucideIcon } from 'lucide-react'
import { Alert, Card } from '@/components/ui'
import { Switch } from '@/components/form'
import { updateOperationAction, type ActionResult, type OperationPatch } from './actions'

type Key = 'scheduler_enabled' | 'reply_scheduler_enabled'

const SWITCHES: { key: Key; label: string; icon: LucideIcon; color: string; on: string; off: string; confirm: string }[] = [
  {
    key: 'scheduler_enabled', label: '게시글 자동화', icon: Send, color: 'var(--chart-1)',
    on: '켜짐 · 하루 계획, 글쓰기(쿠팡글 포함), 승인된 글 게시, 사진 준비가 자동으로 돕니다',
    off: '꺼짐 · 글을 자동으로 계획하거나 쓰거나 올리지 않습니다',
    confirm: '게시글 자동화를 켜면 하루 계획·글 생성·사진 변형이 자동으로 돌고 비용이 발생합니다. 켤까요?',
  },
  {
    key: 'reply_scheduler_enabled', label: '댓글 자동화', icon: MessageCircle, color: 'var(--chart-4)',
    on: '켜짐 · 정한 주기마다 댓글을 모으고, 댓글 자동화 설정대로 답글 초안을 만들거나 올립니다',
    off: '꺼짐 · 댓글을 자동으로 모으지 않습니다 (받은 댓글의 \'지금 확인\' 으로만)',
    confirm: '댓글 자동화를 켜면 주기마다 댓글을 모으고, 설정에 따라 답글 초안을 만들어 비용이 발생합니다. 켤까요?',
  },
]

export function OperationPanel({ postsOn, repliesOn }: { postsOn: boolean; repliesOn: boolean }) {
  const [state, setState] = useState<Record<Key, boolean>>({ scheduler_enabled: postsOn, reply_scheduler_enabled: repliesOn })
  const [result, setResult] = useState<ActionResult | null>(null)
  const [pending, startTransition] = useTransition()

  function toggle(key: Key, next: boolean, confirm: string) {
    if (next && !window.confirm(confirm)) return
    setState((s) => ({ ...s, [key]: next }))
    startTransition(async () => {
      try {
        const r = await updateOperationAction({ [key]: next } as OperationPatch)
        setResult(r)
        if (!r.ok) setState((s) => ({ ...s, [key]: !next }))
      } catch {
        setState((s) => ({ ...s, [key]: !next }))
        setResult({ ok: false, message: '저장 응답을 확인하지 못했습니다. 새로고침해 현재 상태를 확인하세요.' })
      }
    })
  }

  return (
    <Card as="section">
      <div className="grid gap-3 md:grid-cols-2">
        {SWITCHES.map((s) => (
          <div key={s.key} className="flex items-center justify-between gap-3 rounded-[var(--radius-md)] border border-border p-3"
            style={{ borderLeft: `4px solid ${s.color}` }}>
            <span className="flex items-start gap-2">
              <s.icon size={18} aria-hidden className="mt-[2px] shrink-0" style={{ color: s.color }} />
              <span>
                <span className="block text-[15px] font-semibold">{s.label}</span>
                <span className="block text-xs text-muted-foreground">{state[s.key] ? s.on : s.off}</span>
              </span>
            </span>
            <Switch label={s.label} checked={state[s.key]} disabled={pending} onChange={(next) => toggle(s.key, next, s.confirm)} />
          </div>
        ))}
      </div>
      {result ? <div className="mt-2"><Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert></div> : null}
    </Card>
  )
}
