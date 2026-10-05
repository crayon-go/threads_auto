'use client'

import { useState, useTransition } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { Textarea } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { addRuleAction, deleteRuleAction, updateRuleAction, type ActionResult } from './actions'

export type RuleView = { id: number; rule: string; count: number; example: string | null }

/**
 * '쓰지 말 것' 목록. 승인 큐에서 사유를 적고 글을 지우면 여기에 모인다 — 같은 사유는 한 줄로 합치고 횟수만 올린다.
 * 다음 글·이어쓰기를 쓸 때 이 목록이 그대로 들어간다. 고치거나 지우거나 직접 더할 수 있다.
 */
export function DeletionRules({ rules }: { rules: RuleView[] }) {
  const { notify } = useActionNotice()
  const [pending, start] = useTransition()
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [adding, setAdding] = useState('')

  function run(fn: () => Promise<ActionResult>, done?: () => void) {
    start(async () => {
      let r: ActionResult
      try { r = await fn() } catch { r = { ok: false, message: ACTION_NETWORK_ERROR } }
      notify(r)
      if (r.ok) done?.()
    })
  }

  return (
    <Card as="section">
      <CardTitle>쓰지 말 것</CardTitle>
      <p className="mb-3 text-xs text-muted-foreground">
        승인 큐에서 사유를 적고 지운 글의 사유가 모입니다. 같은 사유는 한 줄로 합치고 횟수만 올립니다. 다음 글과 이어쓰기를 쓸 때 이 목록을 참고합니다.
      </p>
      {rules.length === 0 ? (
        <p className="mb-3 text-[15px] text-muted-foreground">아직 없습니다. 승인 큐에서 사유를 적고 지우거나 아래에 직접 더하세요.</p>
      ) : (
        <ul className="mb-3 flex flex-col gap-2">
          {rules.map((r) => (
            <li key={r.id} className="rounded-[var(--radius-md)] border border-border p-2.5">
              {editing === r.id ? (
                <form className="flex flex-col gap-1.5" onSubmit={(e) => { e.preventDefault(); run(() => updateRuleAction(r.id, draft), () => setEditing(null)) }}>
                  <Textarea aria-label="쓰지 말 것 고치기" rows={2} value={draft} maxLength={300} onChange={(e) => setDraft(e.target.value)} />
                  <span className="flex gap-1.5">
                    <Button type="submit" size="sm" variant="primary" loading={pending} disabled={!draft.trim()}>저장</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>취소</Button>
                  </span>
                </form>
              ) : (
                <>
                  <p className="text-[15px] whitespace-pre-wrap break-words">{r.rule}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    이 이유로 지운 글 {r.count}개{r.example ? ` · 예: ${r.example}` : ''}
                  </p>
                  <span className="mt-1.5 flex gap-1.5">
                    <Button size="sm" variant="ghost" icon={Pencil} disabled={pending} onClick={() => { setEditing(r.id); setDraft(r.rule) }}>고치기</Button>
                    <Button size="sm" variant="ghost" icon={Trash2} disabled={pending} onClick={() => run(() => deleteRuleAction(r.id))}>삭제</Button>
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="flex flex-col gap-1.5" onSubmit={(e) => { e.preventDefault(); run(() => addRuleAction(adding), () => setAdding('')) }}>
        <Textarea aria-label="쓰지 말 것 더하기" rows={2} value={adding} maxLength={300} placeholder="직접 더하기 — 예: 다이어트 수치를 자랑하듯 쓰지 않는다" onChange={(e) => setAdding(e.target.value)} />
        <span><Button type="submit" size="sm" icon={Plus} loading={pending} disabled={!adding.trim()}>더하기</Button></span>
      </form>
    </Card>
  )
}
