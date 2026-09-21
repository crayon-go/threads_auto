'use client'

import Image from 'next/image'
import { useEffect, useState, useTransition } from 'react'
// next/image 의 Image 와 이름이 겹쳐 별칭을 준다
import {
  AlertTriangle,
  Image as ImageIcon,
  Loader2,
  Mountain,
  RotateCcw,
  ScanEye,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  UserRound,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui'
import { Button } from '@/components/button'
import { Overlay } from '@/components/overlay'
import {
  cancelVariationAction,
  classifySubject,
  deleteAsset,
  discardVariation,
  passAsset,
  quarantineAsset,
  queueVariation,
  recheckAsset,
  screenNow,
  type ActionResult,
} from './actions'
import { useVariationJob } from './variation-tracker'

export type AssetView = {
  id: number
  filename: string
  kind: 'image' | 'video'
  status: 'inbox' | 'reserved' | 'used' | 'missing' | 'rejected'
  size: string
  when: string
  /** 게시 전 사진 검사 결과 (media-screener) */
  screen: 'pending' | 'passed' | 'blocked' | 'skipped'
  /** 격리 사유 — 사람이 읽는 한 줄 */
  screenReason: string | null
  /** 걸린 항목 한글 라벨 */
  screenFlags: string[]
  /** 인물 유무. null 은 미분류 — 카드에서 지정할 수 있다 */
  subject: 'person' | 'scene' | null
  /** 카테고리 키 (필터 링크용) */
  category: string | null
  /** 카테고리 한글 라벨 (없으면 null) */
  categoryLabel: string | null
  /** rejected 사유 등 */
  note: string | null
  /** 서명된 미리보기 URL. media/ 밖이거나 파일이 없으면 null */
  previewUrl: string | null
  fullUrl: string | null
  /** 변형본 미리보기 URL (없으면 null) */
  variationUrl: string | null
  /** 등록된 변형본 썸네일. 원본 대신 카드에 표시한다. */
  variationThumbUrl: string | null
  /** 마지막 변형 실패 사유. 변형본이 없고 실패 기록이 있을 때만 값이 있다 */
  variationError: string | null
  /** 자동 재시도 한도에 도달한 사진. 원본으로 대신 게시하지 않는다. */
  variationGaveUp: boolean
  usedByPostId: number | null
}

const STATUS: Record<
  AssetView['status'],
  { label: string; tone: 'neutral' | 'warn' | 'success' | 'danger' }
> = {
  inbox: { label: '미사용', tone: 'neutral' },
  reserved: { label: '사용 예정', tone: 'warn' },
  used: { label: '사용 완료', tone: 'success' },
  missing: { label: '파일 없음', tone: 'danger' },
  rejected: { label: '게시 불가', tone: 'danger' },
}

/** 검사 상태 배지. 'passed' 는 배지를 달지 않는다 — 통과가 기본이라 화면이 시끄러워진다. */
const SCREEN: Record<
  AssetView['screen'],
  { label: string; tone: 'neutral' | 'warn' | 'success' | 'danger' } | null
> = {
  pending: { label: '검사 대기', tone: 'warn' },
  blocked: { label: '검사 격리', tone: 'danger' },
  skipped: { label: '검사 안 함', tone: 'neutral' },
  passed: null,
}

export function AssetCard({
  asset,
  priority = false,
  variationDisabledReason,
}: {
  asset: AssetView
  variationDisabledReason: string | null
  /** 첫 화면에 보이는 카드에만 true — LCP 이미지를 미리 불러온다 */
  priority?: boolean
}) {
  const [result, setResult] = useState<{ at: number; r: ActionResult } | null>(null)
  const [pending, startTransition] = useTransition()
  // 보관·변형은 각자 진행 상태를 갖는다. 변형 작업의 표시와 보관 버튼이 서로 묶이지 않게 한다.
  const [deleting, startDelete] = useTransition()
  const [varPending, startVariation] = useTransition()
  const [hoverCancel, setHoverCancel] = useState(false)
  const [compare, setCompare] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const variation = useVariationJob(asset.id)
  const status = STATUS[asset.status]
  const screen = SCREEN[asset.screen]
  // 이 카드의 수동 통과·격리 버튼은 미배정 사진에만 표시한다.
  const screenable = asset.status === 'inbox'

  function run(fn: () => Promise<ActionResult>, start = startTransition) {
    start(async () => {
      setResult({ at: Date.now(), r: await fn() })
    })
  }

  // 변형 대기열의 결과는 이 카드의 액션 응답보다 나중에 온다 — 더 새로운 쪽을 보여 준다
  const shown =
    variation.recent && (!result || variation.recent.at > result.at)
      ? { ok: variation.recent.ok, message: variation.recent.message }
      : result?.r ?? null
  const job = variation.job
  const hasJob = Boolean(job)
  const canVary = asset.kind === 'image' && asset.status !== 'missing' && asset.status !== 'rejected'
  const creationBlocked = asset.status !== 'inbox' && asset.status !== 'reserved'
    ? '이미 사용했거나 현재 상태에서는 사진을 변형할 수 없습니다.'
    : variationDisabledReason
  const failed = !asset.variationUrl && Boolean(asset.variationError)
  // 작업이 끝나 버튼이 사라질 때 hover 상태를 지운다 — 남겨 두면 다음 작업의 버튼이
  // 마우스를 올리지도 않았는데 '취소' 로 뜬다
  useEffect(() => {
    if (!hasJob) setHoverCancel(false)
  }, [hasJob])

  return (
    <li
      className={`flex flex-col overflow-hidden rounded-[var(--radius-lg)] border bg-card transition-[border-color,box-shadow,background-color] duration-[180ms] ${
        job
          ? // 변형 중인 카드는 한눈에 구분돼야 한다 — 테두리·링·배경을 같은 색으로 올린다
            'border-primary bg-primary/5 shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-primary)_28%,transparent)]'
          : failed
            ? 'border-destructive/50'
            : 'border-border'
      }`}
    >
      <div className="relative aspect-square bg-muted">
        {asset.previewUrl ? (
          asset.kind === 'video' ? (
            <video
              src={asset.previewUrl}
              controls
              preload="metadata"
              className="h-full w-full object-cover"
            />
          ) : asset.variationThumbUrl ? (
            // 등록된 변형본이 있으면 크게 보여 준다.
            // 원본은 구석에 작게 붙여 "무엇에서 나왔나" 를 잃지 않게 하고, 누르면 나란히 비교한다.
            <>
              <Image
                src={asset.variationThumbUrl}
                alt={`${asset.filename} 변형본`}
                fill
                sizes="(max-width: 640px) 50vw, 240px"
                unoptimized
                priority={priority}
                className="object-cover"
              />
              <Image
                src={asset.previewUrl}
                alt={`${asset.filename} 원본`}
                width={72}
                height={72}
                unoptimized
                className="absolute right-1.5 bottom-9 h-[72px] w-[72px] rounded-[var(--radius-md)] border-2 border-card object-cover shadow-[var(--shadow-sm)]"
              />
              <button
                type="button"
                aria-label={`${asset.filename} 원본과 변형 비교`}
                title={asset.filename}
                onClick={() => setCompare(true)}
                className="group absolute inset-0 cursor-pointer"
              >
                <span className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1.5 bg-[color-mix(in_srgb,var(--status-published)_88%,black)] py-1.5 text-xs font-semibold text-white transition-[filter] group-hover:brightness-110">
                  <Sparkles size={13} aria-hidden />
                  변형 완료 — 눌러서 원본과 비교
                </span>
              </button>
            </>
          ) : (
            <>
              <Image
                src={asset.previewUrl}
                alt={asset.filename}
                fill
                sizes="(max-width: 640px) 50vw, 240px"
                unoptimized
                priority={priority}
                className="object-cover"
              />
              {asset.fullUrl ? (
                // 썸네일을 누르면 크게, 큰 화면을 다시 누르면 원래대로
                <button
                  type="button"
                  aria-label={`${asset.filename} 크게 보기`}
                  title={`${asset.filename} — 누르면 크게 봅니다`}
                  onClick={() => setZoomed(true)}
                  className="absolute inset-0 cursor-zoom-in"
                />
              ) : null}
            </>
          )
        ) : (
          <div className="flex h-full items-center justify-center px-2 text-center text-xs text-muted-foreground">
            미리보기를 만들 수 없습니다
          </div>
        )}

        {job ? (
          // 사진 위를 덮어 "지금 이 사진이 만들어지는 중" 을 멀리서도 알 수 있게 한다
          <div
            aria-live="polite"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[color-mix(in_srgb,var(--c-primary)_55%,transparent)] text-white backdrop-blur-[1px]"
          >
            {job.state === 'running' ? (
              <Loader2 size={30} className="animate-spin" aria-hidden />
            ) : (
              <Loader2 size={30} className="opacity-70" aria-hidden />
            )}
            <span className="tnum text-[15px] font-bold drop-shadow">
              {job.state === 'running' ? `변형 중 ${variation.elapsedSec}초` : `대기 ${job.position}번째`}
            </span>
            <span className="text-xs opacity-90">
              {job.state === 'running' ? '보통 2분 걸립니다' : '앞 작업이 끝나면 시작합니다'}
            </span>
          </div>
        ) : asset.variationUrl ? (
          <span className="absolute top-1.5 left-1.5">
            <Badge tone="success" icon={Sparkles}>
              변형 완료
            </Badge>
          </span>
        ) : failed ? (
          <span className="absolute top-1.5 left-1.5">
            <Badge tone="danger" icon={AlertTriangle}>
              변형 실패
            </Badge>
          </span>
        ) : asset.variationGaveUp ? (
          <span className="absolute top-1.5 left-1.5">
            <Badge tone="neutral" icon={ImageIcon}>
              변형 재시도 필요
            </Badge>
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-2">
        {/* 파일명·용량·등록 시각은 카드에서 뺐다 — 훑어보는 화면에서 읽히지 않는 글자다.
            파일명은 크게 보기(오버레이 제목)와 이미지 title 로 남는다. */}
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={status.tone}>{status.label}</Badge>
          {screen ? <Badge tone={screen.tone}>{screen.label}</Badge> : null}
          {asset.subject === 'person' ? (
            <Badge tone="info" icon={UserRound}>
              인물
            </Badge>
          ) : asset.subject === 'scene' ? (
            <Badge tone="neutral" icon={Mountain}>
              {asset.categoryLabel ?? '인물 없음'}
            </Badge>
          ) : (
            <Badge tone="warn">미분류</Badge>
          )}
          {asset.kind === 'video' ? <Badge tone="info">비디오</Badge> : null}
        </div>
        {asset.usedByPostId ? (
          <p className="text-xs text-muted-foreground">게시물 #{asset.usedByPostId}</p>
        ) : null}

        {/* 검사 사유는 격리됐을 때만 표시해 보관·통과 여부를 판단하게 한다. */}
        {asset.screen === 'blocked' && asset.screenReason ? (
          <p className="text-xs text-destructive">
            격리: {asset.screenReason}
            {asset.screenFlags.length ? ` (${asset.screenFlags.join(', ')})` : ''}
          </p>
        ) : null}

        {failed ? (
          <div className="rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/5 p-1.5 text-xs">
            <p className="font-semibold text-destructive">변형 실패 — {asset.variationError}</p>
            <p className="mt-0.5 text-muted-foreground">
              {asset.variationGaveUp
                ? '자동 재시도가 끝났습니다. 원본은 게시하지 않습니다. 아래에서 변형을 다시 시도하세요.'
                : '검증된 변형본이 준비될 때까지 이 사진은 게시되지 않습니다.'}
            </p>
          </div>
        ) : asset.kind === 'image' && !asset.variationUrl && !asset.note ? (
          <p className="text-xs text-muted-foreground">참고용 원본입니다. 검증된 변형본만 게시합니다.</p>
        ) : asset.note ? (
          <p className="text-xs text-destructive">{asset.note}</p>
        ) : null}

        {shown ? (
          <p className={`text-xs ${shown.ok ? 'text-muted-foreground' : 'text-destructive'}`}>
            {shown.message}
          </p>
        ) : null}

        {canVary && !job && !asset.variationUrl && creationBlocked ? (
          <p className="text-xs text-muted-foreground">{creationBlocked}</p>
        ) : null}

        <div className="mt-auto flex flex-wrap gap-1 pt-1">
          {screenable && asset.screen === 'blocked' ? (
            <Button
              size="sm"
              icon={ShieldCheck}
              loading={pending}
              title="잘못된 격리 판정을 통과로 바꿉니다. 사진 게시에는 검증된 변형본이 필요합니다"
              onClick={() => run(() => passAsset(asset.id))}
            >
              통과로 되돌리기
            </Button>
          ) : null}

          {screenable && asset.screen === 'passed' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={ShieldAlert}
              loading={pending}
              title="이 사진을 게시 대상에서 제외합니다. 파일 위치는 바뀌지 않습니다"
              onClick={() => run(() => quarantineAsset(asset.id))}
            >
              격리
            </Button>
          ) : null}

          {/* 이미 글에 붙은 사진도 판정은 받을 수 있어야 한다 — 승인 전에 "이 사진 올려도 되나"
              를 확인하는 경로다. 파일은 옮기지 않고 판정만 기록된다. */}
          {asset.kind === 'image' && asset.status !== 'missing' && asset.status !== 'rejected' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={ScanEye}
              loading={pending}
              title="이 사진 한 장을 지금 검사합니다 (몇 초)"
              onClick={() => run(() => screenNow(asset.id))}
            >
              {asset.screen === 'pending' ? '지금 검사' : '다시 판정'}
            </Button>
          ) : null}

          {asset.status === 'rejected' || asset.status === 'missing' ? (
            <Button
              size="sm"
              icon={RotateCcw}
              loading={pending}
              title={asset.status === 'missing' ? '파일을 원래 위치에 복원한 뒤 다시 검사하세요.' : '파일을 고친 뒤 누르면 다시 검사합니다'}
              onClick={() => run(() => recheckAsset(asset.id))}
            >
              다시 검사
            </Button>
          ) : null}

          {canVary ? (
            job ? (
              // 진행 중·대기 중. 마우스를 올리면(또는 포커스하면) '취소' 로 바뀐다.
              // Button 의 loading 을 쓰지 않는다 — disabled 가 되면 hover 도 click 도 못 받는다.
              <Button
                size="sm"
                variant={hoverCancel ? 'destructive' : 'primary'}
                icon={hoverCancel ? X : undefined}
                disabled={varPending}
                className="tnum"
                title={
                  job.state === 'running'
                    ? '진행 중인 요청을 끊습니다. 이미 과금됐을 수 있습니다'
                    : '대기열에서 뺍니다'
                }
                onMouseEnter={() => setHoverCancel(true)}
                onMouseLeave={() => setHoverCancel(false)}
                onFocus={() => setHoverCancel(true)}
                onBlur={() => setHoverCancel(false)}
                onClick={() =>
                  run(async () => {
                    const r = await cancelVariationAction(asset.id)
                    variation.refresh()
                    return r
                  }, startVariation)
                }
              >
                {hoverCancel ? (
                  '취소'
                ) : job.state === 'running' ? (
                  <>
                    <Loader2 size={14} className="animate-spin" aria-hidden />
                    변형 중 {variation.elapsedSec}초
                  </>
                ) : (
                  `대기 ${job.position}번째`
                )}
              </Button>
            ) : asset.variationUrl ? (
              // 비교는 사진 자체(초록 띠)로 연다 — 여기엔 되돌리기만 남긴다
              <Button
                size="sm"
                variant="ghost"
                icon={Undo2}
                loading={pending}
                title="변형 선택만 해제합니다. 파일과 게시 이력은 남고, 미게시 글은 다시 확인해야 합니다"
                onClick={() => run(() => discardVariation(asset.id))}
              >
                변형 선택 해제
              </Button>
            ) : (
              <Button
                size="sm"
                icon={failed ? AlertTriangle : Sparkles}
                loading={varPending}
                disabled={Boolean(creationBlocked)}
                className={failed ? 'border-destructive/50 text-destructive' : ''}
                title={
                  creationBlocked ?? ((failed ? `직전 시도가 실패했습니다: ${asset.variationError}. ` : '') +
                  '대기열에 넣습니다. 동시에 5장까지 돌고, 1장에 약 2분·약 $0.26 이 듭니다')
                }
                onClick={() =>
                  run(async () => {
                    const r = await queueVariation(asset.id)
                    variation.refresh()
                    return r
                  }, startVariation)
                }
              >
                {failed ? '변형 실패 · 다시 시도' : '변형 만들기'}
              </Button>
            )
          ) : null}

          {/* 인물 유무 재분류. 미분류(폴더 구분 전 등록·studio 전송)를 정리하는 경로이기도 하다 */}
          {asset.subject !== 'person' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={UserRound}
              loading={pending}
              title="인물 사진으로 분류합니다 (파일은 옮기지 않습니다)"
              onClick={() => run(() => classifySubject(asset.id, 'person'))}
            >
              인물로
            </Button>
          ) : null}
          {asset.subject !== 'scene' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={Mountain}
              loading={pending}
              title="인물 없는 사진(사물·풍경 등)으로 분류합니다 (파일은 옮기지 않습니다)"
              onClick={() => run(() => classifySubject(asset.id, 'scene'))}
            >
              인물 없음으로
            </Button>
          ) : null}

          {/* 목록에서만 숨긴다. 원본·변형 파일과 게시 이력은 보존한다. */}
          <Button
            size="sm"
            variant="destructive"
            icon={Trash2}
            loading={deleting}
            title={
              (job ? '진행 중인 변형을 끊고 ' : '') +
              '라이브러리에서만 숨깁니다. 파일과 게시 이력은 남고, 미게시 글의 첨부는 다시 확인해야 합니다'
            }
            onClick={() =>
              run(async () => {
                const r = await deleteAsset(asset.id)
                variation.refresh()
                return r
              }, startDelete)
            }
          >
            목록에서 보관
          </Button>
        </div>
      </div>

      {zoomed && asset.fullUrl ? (
        <Overlay
          label={`${asset.filename} 크게 보기`}
          onClose={() => setZoomed(false)}
          className="cursor-zoom-out bg-black/80"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- 서명 URL 원본을 그대로 띄운다 */}
          <img
            src={asset.fullUrl}
            alt={asset.filename}
            className="max-h-full max-w-full rounded-[var(--radius-md)] object-contain"
          />
        </Overlay>
      ) : null}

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
    <Overlay label={`${filename} 원본과 변형 비교`} onClose={onClose}>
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
            <figcaption className="mb-1 text-xs font-semibold text-muted-foreground">원본 (참고용, 게시 안 함)</figcaption>
            {/* eslint-disable-next-line @next/next/no-img-element -- 서명 URL 이고 크기가 가변이라 next/image 최적화가 무의미하다 */}
            <img src={originalUrl} alt={`${filename} 원본`} className="w-full rounded-[var(--radius-md)]" />
          </figure>
          <figure className="m-0">
            <figcaption className="mb-1 text-xs font-semibold text-muted-foreground">
              등록된 변형본
            </figcaption>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={variationUrl} alt={`${filename} 변형`} className="w-full rounded-[var(--radius-md)]" />
          </figure>
        </div>
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          얼굴·체형·옷차림이 바뀌었다면 &lsquo;변형 선택 해제&rsquo; 후 다시 만드세요.
          파일과 게시 이력은 남으며, 미게시 글은 다시 확인해야 합니다. 원본은 게시하지 않습니다.
        </p>
      </div>
    </Overlay>
  )
}
