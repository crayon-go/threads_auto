'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { Badge } from '@/components/ui'
import { Button } from '@/components/button'
import type { JobSnapshot } from '@/lib/services/studio-snapshot'

type PreviewSource = JobSnapshot['source']

/** The original is for comparison only, never a publishing selection. */
export function SourceTile({ source, compact = false }: { source: PreviewSource; compact?: boolean }) {
  const [enlarged, setEnlarged] = useState(false)
  const url = source.fullUrl ?? source.previewUrl
  return (
    <li>
      <div className="flex flex-col overflow-hidden rounded-[var(--radius-md)] border-2 border-dashed border-border">
        <button
          type="button"
          aria-label="원본 크게 보기"
          disabled={!url}
          onClick={() => setEnlarged(true)}
          className="relative block aspect-square w-full cursor-zoom-in bg-muted disabled:cursor-default"
        >
          {source.previewUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element -- Signed or local object URL. */
            <img src={source.previewUrl} alt="원본 이미지" className="h-full w-full object-contain" />
          ) : (
            <span className="flex h-full items-center justify-center px-2 text-xs text-muted-foreground">
              원본 미리보기가 없습니다
            </span>
          )}
          <span className="absolute top-1.5 left-1.5"><Badge tone="neutral">원본</Badge></span>
        </button>
        <span className={`${compact ? 'p-1.5' : 'p-2'} text-xs text-muted-foreground`} title={source.name}>
          원본 · 비교용
        </span>
      </div>
      {enlarged ? <ImageComparison source={source} onClose={() => setEnlarged(false)} /> : null}
    </li>
  )
}

export function FilePreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [file])
  return (
    <ul className="w-40">
      <SourceTile source={{ name: file.name, previewUrl: url, fullUrl: url }} compact />
    </ul>
  )
}

/** Native modal provides focus containment and Escape; restore the invoking control on close. */
export function ImageComparison({ source, result, onClose }: {
  source: PreviewSource
  result?: { label: string; fullUrl: string | null; previewUrl: string | null }
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const node = dialog.current
    node?.showModal()
    return () => {
      node?.close()
      if (trigger?.isConnected) trigger.focus()
    }
  }, [])
  const images = [
    { label: '원본', url: source.fullUrl ?? source.previewUrl },
    ...(result ? [{ label: result.label, url: result.fullUrl ?? result.previewUrl }] : []),
  ]
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      className="fixed inset-0 m-auto max-h-[94vh] w-[94vw] max-w-[1600px] overflow-auto rounded-[var(--radius-lg)] border border-border bg-card p-4 text-foreground backdrop:bg-black/60"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 id={titleId} className="text-[15px] font-semibold">{result ? `원본과 ${result.label} 비교` : '원본 크게 보기'}</h2>
        <Button type="button" size="sm" onClick={onClose} className="!transition-none">닫기 (Esc)</Button>
      </div>
      <div className={`grid gap-4 ${result ? 'grid-cols-2' : 'grid-cols-1'}`}>
        {images.map((image) => (
          <figure key={image.label} className="min-w-0">
            <figcaption className="mb-2 text-xs text-muted-foreground">{image.label}</figcaption>
            <div className="flex h-[76vh] max-h-[1000px] items-center justify-center bg-muted">
              {image.url ? (
                /* eslint-disable-next-line @next/next/no-img-element -- Full-resolution comparison without cropping. */
                <img src={image.url} alt={image.label} className="h-full w-full object-contain" />
              ) : <p className="text-xs text-muted-foreground">이미지를 불러올 수 없습니다.</p>}
            </div>
          </figure>
        ))}
      </div>
    </dialog>
  )
}
