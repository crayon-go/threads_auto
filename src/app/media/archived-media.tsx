'use client'

import { useRef, useState, useTransition } from 'react'
import { ArchiveRestore, Trash2 } from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button } from '@/components/button'
import { purgeArchivedAction, restoreAssetAction, type ActionResult } from './actions'

export type ArchivedAssetView = {
  id: number; filename: string; kind: 'image' | 'video'; used: boolean; setAside: boolean; when: string
  previewUrl: string | null; fullUrl: string | null
}

export function ArchivedMedia({ assets, total }: { assets: ArchivedAssetView[]; total: number }) {
  const [result, setResult] = useState<ActionResult | null>(null)
  const [restoring, setRestoring] = useState<number | null>(null)
  const [confirmPurge, setConfirmPurge] = useState(false)
  const [pending, startTransition] = useTransition()
  const [purging, startPurge] = useTransition()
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
  function purge() {
    if (busy.current) return
    busy.current = true
    setResult(null)
    startPurge(async () => {
      try { setResult(await purgeArchivedAction()) }
      catch { setResult({ ok: false, message: '비우기 결과를 확인하지 못했습니다. 새로고침해 남은 항목을 확인하세요.' }) }
      finally { busy.current = false; setConfirmPurge(false) }
    })
  }
  return (
    <div className="flex flex-col gap-3">
      {result ? <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert> : null}
      {total > 0 ? (
        confirmPurge ? (
          <Alert tone="danger" title={`${total}개를 완전히 삭제할까요?`}>
            <p>원본과 변형 파일을 디스크에서 지우고 되돌릴 수 없습니다. 게시된 글에 쓰인 사진은 기록이라 남깁니다.</p>
            <div className="mt-2 flex gap-2">
              <Button type="button" size="sm" variant="destructive" icon={Trash2} loading={purging}
                disabled={pending} onClick={purge}>완전 삭제</Button>
              <Button type="button" size="sm" variant="ghost" disabled={purging} onClick={() => setConfirmPurge(false)}>취소</Button>
            </div>
          </Alert>
        ) : (
          <div className="flex justify-end">
            <Button type="button" variant="destructive" icon={Trash2} disabled={pending}
              onClick={() => setConfirmPurge(true)}>삭제함 비우기</Button>
          </div>
        )
      ) : null}
      <p className="text-sm text-muted-foreground">삭제한 사진과 영상은 삭제함을 비우기 전까지 파일이 남아 있어 복원할 수 있습니다. 복원해도 글을 자동으로 승인하거나 게시하지 않습니다.</p>
      {assets.length === 0 ? <Card><p className="text-sm text-muted-foreground">삭제함이 비어 있습니다.</p></Card> : (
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
                  <a href={asset.fullUrl} target="_blank" rel="noreferrer" className="text-sm text-primary underline" aria-label={`${asset.filename} 영상 보기`}>삭제한 영상 보기</a>
                ) : <span className="text-sm text-muted-foreground">미리보기 없음</span>}
              </div>
              <p className="mt-2 truncate text-sm" title={asset.filename}>{asset.filename}</p>
              <div className="my-2 flex items-center gap-2 text-xs text-muted-foreground">
                <Badge tone="neutral">{asset.used ? '사용 완료' : asset.setAside ? '보관했던 사진' : '미사용'}</Badge><span>{asset.when} 삭제</span>
              </div>
              <Button type="button" size="sm" icon={ArchiveRestore} loading={pending && restoring === asset.id}
                disabled={purging || (pending && restoring !== asset.id)} onClick={() => restore(asset.id)}>목록에 복원</Button>
            </Card></li>
          ))}
        </ul>
      )}
    </div>
  )
}
