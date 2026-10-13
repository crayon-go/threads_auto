'use client'

import { useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { Badge, Card } from '@/components/ui'
import { Button } from '@/components/button'
import { Input, Select } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { FEEDBACK_LABELS, type FeedbackKind } from '@/lib/feedback'
import type { FeedbackEntry as Entry } from '@/lib/services/post-feedback'
import { deleteFeedbackAction, updateFeedbackAction } from './actions'

export function FeedbackEntry({ row, updatedLabel }: { row: Entry; updatedLabel: string }) {
  const [pending, start] = useTransition()
  const [editing, setEditing] = useState(false)
  const [removed, setRemoved] = useState(false)
  const [kind, setKind] = useState(row.kind)
  const [note, setNote] = useState(row.note ?? '')
  const [revision, setRevision] = useState(row.revision)
  const [message, setMessage] = useState<string | null>(null)
  const { notify } = useActionNotice()
  useEffect(() => {
    if (!editing) { setKind(row.kind); setNote(row.note ?? ''); setRevision(row.revision) }
  }, [row.kind, row.note, row.revision, editing])
  if (removed) return null

  const remove = () => start(async () => {
    try {
      const result = await deleteFeedbackAction(row.id, row.revision)
      if (result.ok) setRemoved(true)
      else setMessage(result.message)
      notify(result)
    } catch { setMessage(ACTION_NETWORK_ERROR); notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
  })
  return <Card as="article">
    <div className="flex flex-wrap items-center gap-2">
      <Badge tone={row.scope === 'topic' ? 'success' : 'neutral'}>{row.scope === 'topic' ? '소재 선호' : '표현 피드백'}</Badge>
      {row.active ? <Badge tone="info">현재 반영</Badge> : null}
      <span className="ml-auto text-xs text-muted-foreground">수정 {updatedLabel}</span>
    </div>
    {editing ? <form className="mt-3 flex flex-col gap-2" onSubmit={event => {
      event.preventDefault()
      start(async () => {
        try {
          const result = await updateFeedbackAction(row.id, revision, kind, note)
          if (result.ok) setEditing(false)
          setMessage(result.message); notify(result)
        } catch { setMessage(ACTION_NETWORK_ERROR); notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
      })
    }}>
      <Select aria-label="피드백 종류" value={kind} disabled={pending} onChange={event => setKind(event.target.value as FeedbackKind)}>
        {Object.entries(FEEDBACK_LABELS).filter(([key]) => key !== 'topic_like').map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
      <Input aria-label="피드백 메모" value={note} maxLength={300} disabled={pending} onChange={event => setNote(event.target.value)} placeholder="메모 (선택)" />
      <div className="flex gap-2"><Button type="submit" loading={pending}>저장</Button><Button type="button" disabled={pending} onClick={() => setEditing(false)}>수정 취소</Button></div>
    </form> : <>
      <p className="mt-2 text-sm font-semibold">{FEEDBACK_LABELS[row.kind] ?? row.kind}</p>
      {row.note ? <p className="mt-1 whitespace-pre-wrap text-sm">{row.note}</p> : null}
      <div className="mt-3 flex flex-wrap gap-2">
        {row.scope === 'expression' ? <Button size="sm" disabled={pending} onClick={() => { setMessage(null); setEditing(true) }}>수정</Button> : null}
        <Button size="sm" variant="ghost" loading={pending} onClick={remove}>{row.scope === 'topic' ? '소재 좋아요 취소' : '피드백 삭제'}</Button>
      </div>
    </>}
    {message ? <p role="status" className="mt-2 text-sm text-muted-foreground">{message}</p> : null}
    <div className="mt-3 border-t border-border pt-2 text-xs text-muted-foreground">
      {row.existing_post_id ? <Link className="text-primary underline" href={`/posts?post=${row.post_id}#post-${row.post_id}`}>글 #{row.post_id} 확인</Link> : <span>글 #{row.post_id} · 현재 게시물 없음</span>}
      <span> · 기록 당시 버전 {row.content_revision}{row.current_revision !== null ? ` / 현재 ${row.current_revision}` : ''}</span>
      <details className="mt-2"><summary className="cursor-pointer">피드백을 남겼던 원문</summary>
        {row.original_point ? <p className="mt-2 font-semibold">{row.original_point}</p> : null}
        <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">{row.original_text}</p>
      </details>
    </div>
  </Card>
}
