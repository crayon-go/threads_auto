'use client'

import { useState, useTransition } from 'react'
import { Download, Trash2, Undo2 } from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button, DownloadButton } from '@/components/button'
import { deleteAsset, unsetAsideAction, type ActionResult } from './actions'
import { VariantCompare, type VariantView } from './asset-card'

export type AsideAssetView = {
  id: number; filename: string; kind: 'image' | 'video'; when: string; variant: boolean
  previewUrl: string | null; fullUrl: string | null; downloadName: string
  /** 변형본이 있으면 라이브러리와 같은 원본·변형 대조 창을 연다 */
  compare: { originalUrl: string; variationUrl: string; activeVariantId: number; variants: VariantView[] } | null
}

export function AsideMedia({ assets }: { assets: AsideAssetView[] }) {
  const [result, setResult] = useState<ActionResult | null>(null)
  const [busy, setBusy] = useState<{ id: number; action: 'restore' | 'delete' } | null>(null)
  const [pending, startTransition] = useTransition()
  const [comparing, setComparing] = useState<number | null>(null)
  const open = assets.find((a) => a.id === comparing && a.compare)
  function run(id: number, action: 'restore' | 'delete') {
    setBusy({ id, action })
    setResult(null)
    startTransition(async () => {
      try { setResult(await (action === 'restore' ? unsetAsideAction(id) : deleteAsset(id))) }
      catch { setResult({ ok: false, message: '결과를 확인하지 못했습니다. 새로고침해 확인하세요.' }) }
      finally { setBusy(null) }
    })
  }
  return (
    <div className="flex flex-col gap-3">
      {result ? <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert> : null}
      {assets.length === 0 ? (
        <Card><p className="text-sm text-muted-foreground">보관한 사진이 없습니다. 라이브러리 카드의 &lsquo;보관&rsquo; 을 누르면 여기로 옮겨집니다.</p></Card>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {assets.map((asset) => (
            <li key={asset.id}><Card>
              <div className="flex aspect-square items-center justify-center overflow-hidden rounded-[var(--radius-md)] bg-muted">
                {asset.previewUrl && asset.kind === 'image' && asset.compare ? (
                  <button type="button" onClick={() => setComparing(asset.id)} className="h-full w-full cursor-zoom-in"
                    aria-label={`${asset.filename} 원본과 비교`} title="눌러서 원본과 비교">
                    {/* eslint-disable-next-line @next/next/no-img-element -- signed local preview */}
                    <img src={asset.previewUrl} alt={asset.filename} className="h-full w-full object-contain" />
                  </button>
                ) : asset.previewUrl && asset.kind === 'image' ? (
                  <a href={asset.fullUrl ?? asset.previewUrl} target="_blank" rel="noreferrer" className="h-full w-full" aria-label={`${asset.filename} 크게 보기`}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- signed local preview */}
                    <img src={asset.previewUrl} alt={asset.filename} className="h-full w-full object-contain" />
                  </a>
                ) : asset.kind === 'video' && asset.fullUrl ? (
                  <video src={asset.fullUrl} controls preload="metadata" className="h-full w-full object-contain" />
                ) : <span className="text-sm text-muted-foreground">미리보기 없음</span>}
              </div>
              <div className="my-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-mono">#{asset.id}</span>
                <Badge tone={asset.variant ? 'success' : 'neutral'}>{asset.variant ? '변형본' : '원본'}</Badge>
                <span>{asset.when} 보관</span>
              </div>
              <div className="flex flex-wrap gap-1">
                {asset.fullUrl ? (
                  <DownloadButton href={asset.fullUrl} filename={asset.downloadName} icon={Download}
                    title="줄이지 않은 파일 그대로 받습니다">{asset.variant ? '변형본 다운로드' : '원본 다운로드'}</DownloadButton>
                ) : null}
                <Button type="button" size="sm" variant="ghost" icon={Undo2}
                  loading={pending && busy?.id === asset.id && busy.action === 'restore'} disabled={pending}
                  title="라이브러리로 되돌립니다. 다시 글에 쓰일 수 있습니다" onClick={() => run(asset.id, 'restore')}>보관 해제</Button>
                <Button type="button" size="sm" variant="destructive" icon={Trash2}
                  loading={pending && busy?.id === asset.id && busy.action === 'delete'} disabled={pending}
                  title="삭제함으로 옮깁니다. 그곳에서 복원하면 보관한 사진으로 돌아옵니다" onClick={() => run(asset.id, 'delete')}>삭제</Button>
              </div>
            </Card></li>
          ))}
        </ul>
      )}
      {open?.compare ? (
        <VariantCompare assetId={open.id} filename={open.filename} originalUrl={open.compare.originalUrl}
          variationUrl={open.compare.variationUrl} activeVariantId={open.compare.activeVariantId}
          variants={open.compare.variants} refineBlocked={null} onClose={() => setComparing(null)} />
      ) : null}
    </div>
  )
}
