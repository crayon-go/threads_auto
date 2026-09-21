'use client'

import { useRef, useState, useTransition } from 'react'
import { ArchiveRestore } from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button } from '@/components/button'
import { restoreAssetAction, type ActionResult } from './actions'

export type ArchivedAssetView = {
  id: number; filename: string; kind: 'image' | 'video'; used: boolean; when: string
  previewUrl: string | null; fullUrl: string | null
}

export function ArchivedMedia({ assets }: { assets: ArchivedAssetView[] }) {
  const [result, setResult] = useState<ActionResult | null>(null)
  const [restoring, setRestoring] = useState<number | null>(null)
  const [pending, startTransition] = useTransition()
  const busy = useRef(false)
  function restore(id: number) {
    if (busy.current) return
    busy.current = true
    setRestoring(id)
    setResult(null)
    startTransition(async () => {
      try { setResult(await restoreAssetAction(id)) }
      catch { setResult({ ok: false, message: '복원 결과를 확인하지 못했습니다. 다시 눌러도 중복 등록하지 않습니다.' }) }
      finally { busy.current = false; setRestoring(null) }
    })
  }
  return (
    <div className="flex flex-col gap-3">
      {result ? <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert> : null}
      <p className="text-sm text-muted-foreground">원본과 변형 파일은 보존되어 있습니다. 복원해도 글을 자동으로 승인하거나 게시하지 않습니다.</p>
      {assets.length === 0 ? <Card><p className="text-sm text-muted-foreground">보관한 미디어가 없습니다.</p></Card> : (
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {assets.map((asset) => (
            <li key={asset.id}><Card>
              <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-[var(--radius-md)] bg-muted">
                {asset.previewUrl && asset.kind === 'image' ? (
                  <a href={asset.fullUrl ?? asset.previewUrl} target="_blank" rel="noreferrer" className="h-full w-full" aria-label={`${asset.filename} 크게 보기`}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- signed local preview */}
                    <img src={asset.previewUrl} alt={asset.filename} className="h-full w-full object-contain" />
                  </a>
                ) : asset.kind === 'video' && asset.fullUrl ? (
                  <a href={asset.fullUrl} target="_blank" rel="noreferrer" className="text-sm text-primary underline" aria-label={`${asset.filename} 영상 보기`}>보관한 영상 보기</a>
                ) : <span className="text-sm text-muted-foreground">미리보기 없음</span>}
              </div>
              <p className="mt-2 truncate text-sm" title={asset.filename}>{asset.filename}</p>
              <div className="my-2 flex items-center gap-2 text-xs text-muted-foreground">
                <Badge tone="neutral">{asset.used ? '사용 완료' : '미사용'}</Badge><span>{asset.when} 보관</span>
              </div>
              <Button type="button" size="sm" icon={ArchiveRestore} loading={pending && restoring === asset.id}
                disabled={pending && restoring !== asset.id} onClick={() => restore(asset.id)}>목록에 복원</Button>
            </Card></li>
          ))}
        </ul>
      )}
    </div>
  )
}
