'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { Button } from '@/components/button'

/**
 * 내 글 하나의 댓글 묶음. 사람이 접고 펼친 상태를 이 브라우저에 기억한다.
 *
 * 기억한 값이 없으면 서버가 정한 기본값(할 일이 남은 글만 펼침)을 쓴다. 필터·댓글 조회 중에는
 * 찾는 댓글이 숨으면 안 되므로 기억한 값과 상관없이 펼치고, 그때 누른 것은 저장하지 않는다.
 */
const KEY = 'threads-auto-comment-groups'
const BULK = 'comment-groups:set'

function readAll(): Record<string, boolean> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, boolean> : {}
  } catch {
    return {}
  }
}

function save(id: string, open: boolean) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readAll(), [id]: open }))
  } catch {
    // 프라이빗 모드 등에서 실패할 수 있다 — 이번 화면에서만 유지한다
  }
}

export function ThreadGroup({ id, defaultOpen, narrowed, label, summary, children }: {
  id: string
  defaultOpen: boolean
  narrowed: boolean
  label: string
  summary: ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(narrowed || defaultOpen)

  useEffect(() => {
    if (narrowed) return
    const stored = readAll()[id]
    // 서버 렌더와 맞춘 뒤 기억한 값으로 바꾼다 (hydration 불일치 방지)
    if (typeof stored === 'boolean') setOpen(stored)
  }, [id, narrowed])

  useEffect(() => {
    const onBulk = (e: Event) => {
      const next = (e as CustomEvent<boolean>).detail
      setOpen(next)
      if (!narrowed) save(id, next)
    }
    window.addEventListener(BULK, onBulk)
    return () => window.removeEventListener(BULK, onBulk)
  }, [id, narrowed])

  function toggle() {
    const next = !open
    setOpen(next)
    if (!narrowed) save(id, next)
  }

  return (
    <details open={open} aria-label={label} className="group/thread">
      <summary
        className="thread-mine cursor-pointer list-none rounded-[var(--radius-lg)] border border-border p-3 shadow-[var(--shadow-sm)] [&::-webkit-details-marker]:hidden"
        onClick={(e) => {
          // 링크·버튼은 그대로 동작하고, 그 밖을 누르면 접고 펼친다. details 의 기본 토글은 막아 상태를 하나로 둔다.
          if ((e.target as HTMLElement).closest('a, button')) return
          e.preventDefault()
          toggle()
        }}
      >
        {summary}
      </summary>
      {children}
    </details>
  )
}

/** 화면의 모든 묶음을 한꺼번에 접거나 펼친다. 기억한 상태도 함께 바꾼다. */
export function ThreadBulkToggle() {
  const set = (open: boolean) => window.dispatchEvent(new CustomEvent(BULK, { detail: open }))
  return (
    <span className="flex gap-1.5">
      <Button size="sm" variant="ghost" icon={ChevronsUpDown} onClick={() => set(true)}>모두 펼치기</Button>
      <Button size="sm" variant="ghost" icon={ChevronsDownUp} onClick={() => set(false)}>모두 접기</Button>
    </span>
  )
}
