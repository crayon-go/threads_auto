'use client'

/**
 * 게시물에 붙은 사진·영상 미리보기. 승인 큐와 게시물 목록이 같이 쓴다.
 *
 * 썸네일만으로는 얼굴·손처럼 변형이 어긋나기 쉬운 부분이 안 보여서, 눌러서 크게 볼 수 있게 한다.
 * next/image 를 쓰지 않는 이유: 서명·만료가 붙은 URL 이라 최적화 캐시가 의미 없다.
 */
import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Play, ShieldAlert, Sparkles, X } from 'lucide-react'
import { Button } from '@/components/button'
import type { PostMediaView } from '@/lib/media/post-preview'

const BOX = {
  sm: 'h-10 w-10',
  md: 'h-24 w-24',
} as const

export function MediaStrip({
  items,
  size = 'md',
  quiet = false,
}: {
  items: PostMediaView[]
  /** sm — 표 안의 한 줄. md — 승인 큐 카드 */
  size?: keyof typeof BOX
  /** 문제없을 때의 안내 문구를 숨긴다 (변형본이 아닌 사진 경고는 그대로 보인다) */
  quiet?: boolean
}) {
  const [openAt, setOpenAt] = useState<number | null>(null)

  if (items.length === 0) return null

  const quarantined = items.filter((m) => m.screen === 'blocked')

  return (
    <>
      <ul className="flex flex-wrap gap-1.5">
        {items.map((m, i) => (
          <li key={m.id}>
            <Thumb
              item={m}
              size={size}
              index={i}
              total={items.length}
              onOpen={() => setOpenAt(i)}
            />
          </li>
        ))}
      </ul>

      {/* 격리된 사진은 게시가 막힌다 — 승인을 누르기 전에 이유까지 보여 준다 */}
      {quarantined.length > 0 ? (
        <div className="mt-1.5 flex gap-1.5 rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/5 p-2 text-[13px] text-destructive">
          <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="font-semibold">사진 검사에서 격리된 사진입니다 — 이대로는 게시되지 않습니다.</p>
            {quarantined.map((m) => (
              <p key={m.id} className="mt-0.5">
                {m.screenReason ?? '사유가 기록되지 않았습니다.'}
                {m.screenFlags.length ? ` (${m.screenFlags.join(', ')})` : ''}
              </p>
            ))}
            <p className="mt-0.5 text-muted-foreground">
              사진 화면에서 &lsquo;통과로 되돌리기&rsquo; 를 누르거나, 이 글을 버리세요.
            </p>
          </div>
        </div>
      ) : null}

      {/* 변형 경로만으로는 충분하지 않다. 첨부와 변형 등록 정보의 일치 여부를 보여 준다. */}
      {size === 'md' ? (
        (() => {
          const images = items.filter((m) => m.kind === 'image')
          const missing = images.filter((m) => !m.isVerifiedVariant).length
          if (images.length === 0) return null
          if (missing === 0 && quiet) return null
          return missing === 0 ? (
            <p className="mt-1 text-[13px] text-muted-foreground">
              검증된 변형본입니다. 누르면 참고용 원본과 비교할 수 있습니다.
            </p>
          ) : (
            <p className="mt-1 text-[13px] font-medium text-[var(--status-pending)]">
              검증된 변형본이 없는 사진 {missing}장. 원본은 게시하지 않습니다.
              변형을 준비한 뒤 첨부와 본문을 다시 확인하세요.
            </p>
          )
        })()
      ) : null}

      {openAt !== null ? (
        <Lightbox
          items={items}
          index={openAt}
          onIndex={setOpenAt}
          onClose={() => setOpenAt(null)}
        />
      ) : null}
    </>
  )
}

function Thumb({
  item,
  size,
  index,
  total,
  onOpen,
}: {
  item: PostMediaView
  size: keyof typeof BOX
  index: number
  total: number
  onOpen: () => void
}) {
  // 파일이 사라졌거나 서명이 만료되면 깨진 이미지 대신 안내를 보여 준다
  const [broken, setBroken] = useState(false)
  const previewLabel = item.kind === 'video' ? '영상' : item.isVerifiedVariant
    ? '검증된 변형본' : item.isVariation ? '미검증 변형본, 게시 불가' : '참고용 원본, 게시 불가'
  const label = `${item.filename} ${previewLabel} 크게 보기${total > 1 ? ` (${index + 1}/${total})` : ''}`

  if (!item.thumbUrl || broken) {
    return (
      <span
        title={item.filename}
        className={`flex ${BOX[size]} items-center justify-center rounded-[var(--radius-md)] border border-border bg-muted px-1 text-center text-[11px] leading-tight text-muted-foreground`}
      >
        파일 없음
      </span>
    )
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={label}
      title={label}
      className={`relative ${BOX[size]} cursor-pointer overflow-hidden rounded-[var(--radius-md)] border border-border bg-muted transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
    >
      {item.kind === 'video' ? (
        <>
          <video
            src={item.thumbUrl}
            preload="metadata"
            muted
            playsInline
            onError={() => setBroken(true)}
            className="h-full w-full object-cover"
          />
          <span className="absolute inset-0 flex items-center justify-center bg-black/25 text-white">
            <Play size={size === 'sm' ? 12 : 18} aria-hidden />
          </span>
        </>
      ) : (
        /* eslint-disable-next-line @next/next/no-img-element -- 서명·만료 URL 이라 next/image 최적화가 무의미하다 */
        <img
          src={item.thumbUrl}
          alt={item.altText ?? item.filename}
          onError={() => setBroken(true)}
          className="h-full w-full object-cover"
        />
      )}

      {item.isVariation && size !== 'sm' ? (
        <span
          title={item.isVerifiedVariant ? '검증된 변형본' : '미검증 변형본, 게시 불가'}
          className="absolute top-1 left-1 rounded-full bg-black/60 p-0.5 text-white"
        >
          <Sparkles size={11} aria-hidden />
        </span>
      ) : null}
    </button>
  )
}

/** 크게 보기. 캐러셀은 3장까지 붙으므로 좌우로 넘길 수 있어야 한다. */
function Lightbox({
  items,
  index,
  onIndex,
  onClose,
}: {
  items: PostMediaView[]
  index: number
  onIndex: (i: number) => void
  onClose: () => void
}) {
  const item = items[index]
  const many = items.length > 1

  const step = useCallback(
    (delta: number) => onIndex((index + delta + items.length) % items.length),
    [index, items.length, onIndex],
  )

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowRight') step(1)
      else if (e.key === 'ArrowLeft') step(-1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, step])

  // body 로 뽑아낸다 — 셸의 <main> 이 animate-in 으로 transform 을 가져서,
  // 그 안에 두면 fixed 가 화면이 아니라 main 을 기준으로 잡힌다 (스크롤 밖으로 사라진다).
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${item.filename} 미리보기`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3"
      onClick={onClose}
    >
      <div
        className="flex max-h-full w-full max-w-3xl flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <p className="min-w-0 flex-1 truncate font-mono text-xs" title={item.filename}>
            {item.filename}
            {many ? ` · ${index + 1}/${items.length}` : ''}
          </p>
          {many ? (
            <>
              <Button size="sm" variant="ghost" icon={ChevronLeft} onClick={() => step(-1)}>
                이전
              </Button>
              <Button size="sm" variant="ghost" icon={ChevronRight} onClick={() => step(1)}>
                다음
              </Button>
            </>
          ) : null}
          <Button size="sm" variant="ghost" icon={X} onClick={onClose}>
            닫기
          </Button>
        </div>

        <div className="flex-1 overflow-auto bg-muted p-3">
          {!item.fullUrl ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              파일을 찾을 수 없습니다.
            </p>
          ) : item.kind === 'video' ? (
            <video
              src={item.fullUrl}
              controls
              className="mx-auto max-h-[70vh] rounded-[var(--radius-md)]"
            />
          ) : item.originalUrl ? (
            // 겹쳐 놓는 슬라이더보다 나란히 두는 편이 "무엇이 바뀌었나" 판단이 빠르다
            <div className="grid gap-2 sm:grid-cols-2">
              <Pane label="원본 (참고용, 게시 안 함)" src={item.originalUrl} alt={`${item.filename} 원본`} />
              <Pane
                label={item.isVerifiedVariant ? '검증된 변형본' : '미검증 변형본 (게시 불가)'}
                src={item.fullUrl}
                alt={item.altText ?? item.filename}
                emphasis={item.isVerifiedVariant}
              />
            </div>
          ) : (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={item.fullUrl}
              alt={item.altText ?? item.filename}
              className="mx-auto max-h-[70vh] rounded-[var(--radius-md)] object-contain"
            />
          )}
        </div>

        <div className="flex flex-col gap-1 border-t border-border px-3 py-2 text-xs text-muted-foreground">
          <p>
            {item.kind === 'video'
              ? '영상은 원본으로 게시할 수 있습니다.'
              : item.isVariation
                ? `${item.isVerifiedVariant ? '검증된 변형본입니다.' : '미검증 변형본은 게시할 수 없습니다.'} 얼굴·체형·옷차림이 바뀌었다면 변형 선택을 해제하고 다시 만드세요. 파일과 게시 이력은 남으며, 미게시 글은 다시 확인해야 합니다.`
                : '참고용 원본입니다. 원본 사진은 게시하지 않습니다. 검증된 변형본을 준비한 뒤 첨부와 본문을 다시 확인하세요.'}
          </p>
          <p>대체 텍스트 · {item.altText || '없음'}</p>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function Pane({
  label,
  src,
  alt,
  emphasis = false,
}: {
  label: string
  src: string
  alt: string
  /** 등록 정보가 확인된 변형본을 강조한다. */
  emphasis?: boolean
}) {
  return (
    <figure className="m-0">
      <figcaption
        className={`mb-1 text-xs font-semibold ${emphasis ? 'text-primary' : 'text-muted-foreground'}`}
      >
        {label}
      </figcaption>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt}
        className="max-h-[60vh] w-full rounded-[var(--radius-md)] object-contain"
      />
    </figure>
  )
}
