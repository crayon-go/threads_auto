'use client'

import { useState, useTransition } from 'react'
import { Trash2, X } from 'lucide-react'
import { Button } from '@/components/button'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { deleteAssetsAction } from './actions'

const cards = (ids: number[]) =>
  ids.flatMap((id) => Array.from(document.querySelectorAll<HTMLElement>(`[data-asset-id="${id}"]`)))

/** 선택한 카테고리에 지금 보이는 사진을 한 번에 삭제함으로 옮긴다. 게시 예정 사진은 부른 쪽이 빼고 넘긴다. */
export function CategoryDelete({ ids, label, reserved }: { ids: number[]; label: string; reserved: number }) {
  const { notify } = useActionNotice()
  const [pending, start] = useTransition()
  const [open, setOpen] = useState(false)

  // 누르는 즉시 카드를 감춘다. 실패한 카드만 되살리고 이유를 알린다
  const send = () => {
    setOpen(false)
    for (const el of cards(ids)) el.hidden = true
    start(async () => {
      let r: { ok: boolean; message: string; kept: number[] }
      try { r = await deleteAssetsAction(ids) } catch { r = { ok: false, message: ACTION_NETWORK_ERROR, kept: ids } }
      if (!r.ok) {
        for (const el of cards(r.kept)) el.hidden = false
        notify(r)
      }
    })
  }

  if (!ids.length) return null
  const note = reserved ? ` 게시 예정 ${reserved}개는 남깁니다.` : ''
  if (!open) {
    return (
      <Button size="sm" variant="secondary" icon={Trash2} loading={pending} onClick={() => setOpen(true)}
        className="text-destructive" title={`${label}에 보이는 사진을 모두 삭제함으로 옮깁니다.${note}`}>
        {label} 전체 삭제 ({ids.length}개)
      </Button>
    )
  }
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-xs text-muted-foreground">{label} {ids.length}개를 삭제함으로 옮길까요?{note}</span>
      <Button size="sm" variant="destructive" icon={Trash2} autoFocus onClick={send}
        onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false) }}>
        {ids.length}개 삭제
      </Button>
      <Button size="sm" variant="ghost" icon={X} aria-label="취소" onClick={() => setOpen(false)} />
    </span>
  )
}
