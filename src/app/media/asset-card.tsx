'use client'

import Image from 'next/image'
import { useState, useTransition } from 'react'
// next/image 의 Image 와 이름이 겹쳐 별칭을 준다
import { Image as ImageIcon, RotateCcw, Sparkles, Trash2, Undo2, X } from 'lucide-react'
import { Badge } from '@/components/ui'
import { Button } from '@/components/button'
import {
  discardVariation,
  forgetAsset,
  generateVariation,
  recheckAsset,
  type ActionResult,
} from './actions'

export type AssetView = {
  id: number
  filename: string
  kind: 'image' | 'video'
  status: 'inbox' | 'reserved' | 'used' | 'missing' | 'rejected'
  size: string
  when: string
  /** rejected 사유 등 */
  note: string | null
  /** 서명된 미리보기 URL. media/ 밖이거나 파일이 없으면 null */
  previewUrl: string | null
  fullUrl: string | null
  /** 변형본 미리보기 URL (없으면 null) */
  variationUrl: string | null
  /** 변형을 재시도 한도까지 실패해 잡이 포기한 사진 — 원본으로 게시된다 */
  variationGaveUp: boolean
  usedByPostId: number | null
}

const STATUS: Record<
  AssetView['status'],
  { label: string; tone: 'neutral' | 'warn' | 'success' | 'danger' }
> = {
  inbox: { label: '사용 가능', tone: 'neutral' },
  reserved: { label: '사용 예정', tone: 'warn' },
  used: { label: '사용 완료', tone: 'success' },
  missing: { label: '파일 없음', tone: 'danger' },
  rejected: { label: '게시 불가', tone: 'danger' },
}

export function AssetCard({
  asset,
  priority = false,
}: {
  asset: AssetView
  /** 첫 화면에 보이는 카드에만 true — LCP 이미지를 미리 불러온다 */
  priority?: boolean
}) {
  const [result, setResult] = useState<ActionResult | null>(null)
  const [pending, startTransition] = useTransition()
  const [compare, setCompare] = useState(false)
  const [confirmForget, setConfirmForget] = useState(false)
  const status = STATUS[asset.status]

  function run(fn: () => Promise<ActionResult>) {
    startTransition(async () => {
      setResult(await fn())
      setConfirmForget(false)
    })
  }

  return (
    <li className="flex flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-card">
      <div className="relative aspect-square bg-muted">
        {asset.previewUrl ? (
          asset.kind === 'video' ? (
            <video
              src={asset.previewUrl}
              controls
              preload="metadata"
              className="h-full w-full object-cover"
            />
          ) : (
            <Image
              src={asset.previewUrl}
              alt={asset.filename}
              fill
              sizes="(max-width: 640px) 50vw, 240px"
              unoptimized
              priority={priority}
              className="object-cover"
            />
          )
        ) : (
          <div className="flex h-full items-center justify-center px-2 text-center text-xs text-muted-foreground">
            미리보기를 만들 수 없습니다
          </div>
        )}

        {asset.variationUrl ? (
          <span className="absolute top-1.5 left-1.5">
            <Badge tone="info" icon={Sparkles}>
              변형 있음
            </Badge>
          </span>
        ) : asset.variationGaveUp ? (
          <span className="absolute top-1.5 left-1.5">
            <Badge tone="neutral" icon={ImageIcon}>
              원본으로 게시
            </Badge>
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-2">
        <p className="truncate font-mono text-xs" title={asset.filename}>
          {asset.filename}
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={status.tone}>{status.label}</Badge>
          <Badge tone={asset.kind === 'video' ? 'info' : 'neutral'}>
            {asset.kind === 'video' ? '비디오' : '사진'}
          </Badge>
          <span className="tnum text-xs text-muted-foreground">{asset.size}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {asset.when}
          {asset.usedByPostId ? ` · 게시물 #${asset.usedByPostId}` : ''}
        </p>

        {asset.note ? (
          // 변형 실패는 게시를 막지 않는다 (원본으로 올라간다) → 빨강이 아니라 회색으로 둔다
          <p
            className={`text-xs ${asset.variationGaveUp ? 'text-muted-foreground' : 'text-destructive'}`}
          >
            {asset.note}
          </p>
        ) : null}

        {result ? (
          <p className={`text-xs ${result.ok ? 'text-muted-foreground' : 'text-destructive'}`}>
            {result.message}
          </p>
        ) : null}

        <div className="mt-auto flex flex-wrap gap-1 pt-1">
          {asset.status === 'rejected' ? (
            <Button
              size="sm"
              icon={RotateCcw}
              loading={pending}
              title="파일을 고친 뒤 누르면 다시 검사합니다"
              onClick={() => run(() => recheckAsset(asset.id))}
            >
              다시 검사
            </Button>
          ) : null}

          {asset.kind === 'image' && asset.status !== 'missing' && asset.status !== 'rejected' ? (
            asset.variationUrl ? (
              <>
                <Button size="sm" onClick={() => setCompare(true)}>
                  원본과 비교
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Undo2}
                  loading={pending}
                  onClick={() => run(() => discardVariation(asset.id))}
                >
                  변형 취소
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                icon={Sparkles}
                loading={pending}
                title={
                  asset.variationGaveUp
                    ? '자동 변형을 포기한 사진입니다. 약 2분이 걸리고 1장에 약 $0.26 이 듭니다'
                    : '약 2분이 걸리고 1장에 약 $0.26 이 듭니다'
                }
                onClick={() => run(() => generateVariation(asset.id))}
              >
                {pending
                  ? '변형 중 (~2분)'
                  : asset.variationGaveUp
                    ? '다시 변형'
                    : '변형 만들기'}
              </Button>
            )
          ) : null}

          {asset.status !== 'reserved' ? (
            confirmForget ? (
              <Button
                size="sm"
                variant="destructive"
                icon={Trash2}
                loading={pending}
                onClick={() => run(() => forgetAsset(asset.id))}
              >
                정말 제거
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                icon={Trash2}
                onClick={() => setConfirmForget(true)}
              >
                목록에서 제거
              </Button>
            )
          ) : null}
        </div>
      </div>

      {compare && asset.variationUrl && asset.fullUrl ? (
        <CompareDialog
          filename={asset.filename}
          originalUrl={asset.fullUrl}
          variationUrl={asset.variationUrl}
          onClose={() => setCompare(false)}
        />
      ) : null}
    </li>
  )
}

/**
 * 원본 vs 변형 대조. 얼굴이 바뀌지 않았는지 사람이 직접 확인해야 하므로
 * 나란히 크게 보여 준다 (겹쳐 놓는 슬라이더보다 차이 판단이 쉽다).
 */
function CompareDialog({
  filename,
  originalUrl,
  variationUrl,
  onClose,
}: {
  filename: string
  originalUrl: string
  variationUrl: string
  onClose: () => void
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${filename} 원본과 변형 비교`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3"
      onClick={onClose}
    >
      <div
        className="flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <p className="truncate font-mono text-xs">{filename}</p>
          <Button size="sm" variant="ghost" icon={X} onClick={onClose}>
            닫기
          </Button>
        </div>
        <div className="grid gap-2 overflow-auto p-3 sm:grid-cols-2">
          <figure className="m-0">
            <figcaption className="mb-1 text-xs font-semibold text-muted-foreground">원본</figcaption>
            {/* eslint-disable-next-line @next/next/no-img-element -- 서명 URL 이고 크기가 가변이라 next/image 최적화가 무의미하다 */}
            <img src={originalUrl} alt={`${filename} 원본`} className="w-full rounded-[var(--radius-md)]" />
          </figure>
          <figure className="m-0">
            <figcaption className="mb-1 text-xs font-semibold text-muted-foreground">
              변형 (게시에 사용됨)
            </figcaption>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={variationUrl} alt={`${filename} 변형`} className="w-full rounded-[var(--radius-md)]" />
          </figure>
        </div>
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          얼굴·체형·옷차림이 바뀌었다면 &lsquo;변형 취소&rsquo; 를 눌러 원본으로 게시하세요. 반복해서 어긋나면
          설정에서 변형 프롬프트를 조정하는 편이 낫습니다.
        </p>
      </div>
    </div>
  )
}
