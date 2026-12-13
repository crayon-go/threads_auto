'use client'

import { useState, useTransition } from 'react'
import { Check, Play, Trash2 } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { useDashboardRefresh } from '@/components/dashboard-refresh'
import { deletePhotosAction } from './actions'

export type PhotoView = { id: number; filename: string; kind: 'image' | 'video'; previewUrl: string | null }

/** 사진 목록 — 눌러서 고르고 한 번에 지운다. 삭제함 없이 바로 지워진다 */
export function PhotoGrid({ photos }: { photos: PhotoView[] }) {
  const refresh = useDashboardRefresh()
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [deleting, startDelete] = useTransition()
  const toggle = (id: number) => setSelected((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const all = selected.size === photos.length

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => setSelected(all ? new Set() : new Set(photos.map((p) => p.id)))} disabled={deleting}>
          {all ? '선택 해제' : '이 쪽 전체 선택'}
        </Button>
        {selected.size > 0 ? (
          <Button size="sm" variant="destructive" icon={Trash2} loading={deleting} disabled={deleting}
            onClick={() => {
              if (!window.confirm(`${selected.size}장을 지울까요? 되돌릴 수 없습니다.`)) return
              const ids = [...selected]
              setResult(null)
              startDelete(async () => {
                const r = await deletePhotosAction(ids)
                setResult(r)
                setSelected(new Set())
                refresh()
              })
            }}>
            {selected.size}장 삭제
          </Button>
        ) : null}
      </div>
      {result ? <Alert tone={result.ok ? 'success' : 'danger'}><p role="status">{result.message}</p></Alert> : null}
      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
        {photos.map((p, i) => {
          const on = selected.has(p.id)
          return (
            <li key={p.id}>
              <button type="button" onClick={() => toggle(p.id)} aria-pressed={on} aria-label={`${p.filename} ${on ? '선택 해제' : '선택'}`}
                className={`relative block aspect-square w-full cursor-pointer overflow-hidden rounded-[var(--radius-md)] border bg-muted ${on ? 'border-foreground ring-2 ring-foreground' : 'border-border'}`}>
                {p.previewUrl ? (
                  p.kind === 'image'
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={p.previewUrl} alt="" loading={i < 6 ? 'eager' : 'lazy'} className="h-full w-full object-cover" />
                    : <video src={p.previewUrl} muted preload="metadata" className="h-full w-full object-cover" />
                ) : null}
                {p.kind === 'video' ? <Play size={18} aria-hidden className="absolute bottom-1.5 left-1.5 text-white drop-shadow" /> : null}
                {on ? (
                  <span className="absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-foreground text-background">
                    <Check size={14} aria-hidden />
                  </span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
