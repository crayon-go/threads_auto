'use client'

import Image from 'next/image'
import { useEffect, useState, useTransition } from 'react'
// next/image 의 Image 와 이름이 겹쳐 별칭을 준다
import {
  AlertTriangle,
  BadgeCheck,
  Check,
  BookmarkCheck,
  Download,
  Grid3x3,
  Image as ImageIcon,
  Loader2,
  Mountain,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  UserRound,
  Wand2,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui'
import { Button, DownloadButton } from '@/components/button'
import { Textarea } from '@/components/form'
import { Overlay } from '@/components/overlay'
import { ACTION_NETWORK_ERROR } from '@/components/action-notice'
import { REFINE_GUIDE_MAX } from '@/lib/media/refine'
import type { VariationJobView } from '@/lib/services/variation-queue'
import {
  cancelVariationAction,
  classifySubject,
  confirmPersonAction,
  deleteAsset,
  purgeBlockedAction,
  discardVariation,
  passAsset,
  queueVariation,
  applyOriginalAction,
  recheckAsset,
  refineVariation,
  selectVariant,
  setAsideAction,
  setPriorityAction,
  type ActionResult,
} from './actions'
import { useVariationJob } from './variation-tracker'
import { useConfirmSelection } from './confirm-selection'
import { MosaicDialog } from './mosaic-dialog'

/** 한 사진의 변형 결과 하나. 원본에서 바로 만든 것은 parentId·guide 가 없다. */
export type VariantView = {
  id: number
  thumbUrl: string | null
  url: string | null
  parentId: number | null
  guide: string | null
  when: string
  /** 줄이지 않은 파일 그대로 받는 서명 URL */
  downloadUrl: string | null
  downloadName: string
}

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
  /** 격리 이력 — 사람이 격리를 풀어 준 사진이면 그때의 짧은 사유 (2026-11-23 사용자) */
  releasedReason?: string | null
  /** 우선 사진 — 사진 글을 쓸 때 이 사진부터 쓴다 (2026-11-25 사용자) */
  priority?: boolean
  /** 걸린 항목 한글 라벨 */
  screenFlags: string[]
  /** 본인 아닌 이름이 읽혀 격리됐고, 아직 글에 안 쓴 사진 — 가릴 곳을 골라 모자이크할 수 있다 */
  canMosaic?: boolean
  /** AI 티 처리 — retrying(다시 만드는 중)·fixed(다시 만들어 해결)·failed(남음 — 배지는 'AI 티' 만, 2026-11-23 부연 설명 빼기) */
  aiLook: { state: 'retrying' | 'fixed' | 'failed'; reason: string | null } | null
  /** 인물 유무. null 은 미분류 — 카드에서 지정할 수 있다 */
  subject: 'person' | 'scene' | null
  /** 카테고리 키 (필터 링크용) */
  category: string | null
  /** 카테고리 한글 라벨 (없으면 null) */
  categoryLabel: string | null
  /** 찍은 곳 키 (NULL 은 아직 안 매김) */
  region?: string | null
  /** 찍은 곳 한글 라벨. 모르거나 안 매겼으면 null */
  regionLabel?: string | null
  /** 인물 사진에 나오는 사람 수 (one·multi) */
  people?: string | null
  peopleLabel?: string | null
  /** 인물 사진의 글자 (overlay·scene·no) */
  hasText?: string | null
  /** 격리 사유 키 (격리된 사진만) */
  whys?: string[]
  /** rejected 사유 등 */
  note: string | null
  /** 서명된 미리보기 URL. media/ 밖이거나 파일이 없으면 null */
  previewUrl: string | null
  fullUrl: string | null
  /** 변형본 미리보기 URL (없으면 null) */
  variationUrl: string | null
  /** 등록된 변형본 썸네일. 원본 대신 카드에 표시한다. */
  variationThumbUrl: string | null
  /** 등록된 변형본. 없으면 null */
  activeVariantId: number | null
  /** 등록된 것이 AI 변형본이 아니라 '원본 그대로 사용' 으로 만든 사본인지 */
  variationIsOriginal?: boolean
  /** 인물 사진의 지금 변형본을 사람이 게시해도 된다고 확인했는지 (인물 사진은 확인해야만 게시된다) */
  personConfirmed?: boolean
  /** 이 사진의 변형 결과 전부 (오래된 순) */
  variants: VariantView[]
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
  // 삭제·변형은 각자 진행 상태를 갖는다. 변형 작업의 표시와 삭제 버튼이 서로 묶이지 않게 한다.
  const [deleting, startDelete] = useTransition()
  const [varPending, startVariation] = useTransition()
  const [hoverCancel, setHoverCancel] = useState(false)
  const [compare, setCompare] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [mosaic, setMosaic] = useState(false)
  const variation = useVariationJob(asset.id)
  const status = STATUS[asset.status]
  const screen = SCREEN[asset.screen]
  // 이 카드의 수동 통과 버튼은 미배정 사진에만 표시한다.
  const screenable = asset.status === 'inbox'
  // 인물 사진은 변형본이 있고 아직 쓰지 않았을 때 게시 확인을 받는다
  // 카드·크게 보기·비교 창이 같은 문구를 쓴다
  const blockedText = asset.screen === 'blocked' && asset.screenReason
    ? `격리: ${asset.screenReason}${asset.screenFlags.length ? ` (${asset.screenFlags.join(', ')})` : ''}` : null
  const releasedText = asset.screen !== 'blocked' && asset.releasedReason ? `격리 이력: ${asset.releasedReason}` : null
  const needsConfirm = asset.kind === 'image' && asset.subject === 'person' && Boolean(asset.variationUrl) &&
    (asset.status === 'inbox' || asset.status === 'reserved')
  // 여러 장 골라 확인하는 중이면 카드를 누를 때 비교 대신 선택이 바뀐다
  const selection = useConfirmSelection()
  const selectable = selection.active && needsConfirm && !asset.personConfirmed
  const picked = selectable && selection.selected.has(asset.id)

  function run(fn: () => Promise<ActionResult>, start = startTransition) {
    start(async () => {
      setResult({ at: Date.now(), r: await fn() })
    })
  }

  // 목록에서 빠지는 작업(삭제·보관)은 누르는 즉시 카드를 감춘다. 실패했을 때만 되살려 이유를 보여 준다
  const [removed, setRemoved] = useState(false)
  function remove(fn: () => Promise<ActionResult>, start = startTransition) {
    setRemoved(true)
    start(async () => {
      let r: ActionResult
      try { r = await fn() } catch { r = { ok: false, message: ACTION_NETWORK_ERROR } }
      if (!r.ok) {
        setRemoved(false)
        setResult({ at: Date.now(), r })
      }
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

  if (removed) return null
  return (
    <li
      data-asset-id={asset.id}
      className={`flex flex-col overflow-hidden rounded-[var(--radius-lg)] border bg-card transition-[border-color,box-shadow,background-color,opacity] duration-[180ms] ${
        selection.active && !selectable ? 'opacity-40 ' : ''}${
        picked
          ? 'border-primary shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-primary)_45%,transparent)]'
          : job
          ? // 변형 중인 카드는 한눈에 구분돼야 한다 — 테두리·링·배경을 같은 색으로 올린다
            'border-primary bg-primary/5 shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-primary)_28%,transparent)]'
          : failed
            ? 'border-destructive/50'
            : 'border-border'
      }`}
    >
      <div className="relative aspect-square bg-muted">
        {asset.aiLook ? <AiLookLabel aiLook={asset.aiLook} /> : null}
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

        {selectable ? (
          <button
            type="button"
            aria-pressed={picked}
            aria-label={`#${asset.id} ${picked ? '선택 해제' : '선택'}`}
            onClick={() => selection.toggle(asset.id)}
            className="absolute inset-0 z-10 cursor-pointer"
          >
            <span className={`absolute top-2 right-2 flex h-7 w-7 items-center justify-center rounded-full border-2 ${
              picked ? 'border-primary bg-primary text-white' : 'border-white bg-black/30 text-transparent'}`}>
              <Check size={16} aria-hidden />
            </span>
          </button>
        ) : null}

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
            <Badge tone="success" icon={asset.variationIsOriginal ? ImageIcon : Sparkles}>
              {asset.variationIsOriginal ? '원본 사용' : '변형 완료'}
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
          <span className="font-mono text-xs text-muted-foreground" title="사진 번호. 활동 로그와 답변에서 이 번호로 가리킵니다">#{asset.id}</span>
          <Badge tone={status.tone}>{status.label}</Badge>
          {screen ? <Badge tone={screen.tone}>{screen.label}</Badge> : null}
          {asset.subject === 'person' ? (
            <Badge tone="info" icon={UserRound}>
              {asset.categoryLabel ?? '인물'}{asset.peopleLabel ? ` · ${asset.peopleLabel}` : ''}{asset.hasText === 'overlay' ? ' · 넣은 글자' : asset.hasText === 'scene' ? ' · 사진 속 글자' : ''}
            </Badge>
          ) : asset.subject === 'scene' ? (
            <Badge tone="neutral" icon={Mountain}>
              {asset.categoryLabel ?? '인물 없음'}{asset.regionLabel ? ` · ${asset.regionLabel}` : ''}
            </Badge>
          ) : (
            <Badge tone="warn">미분류</Badge>
          )}
          {asset.kind === 'video' ? <Badge tone="info">비디오</Badge> : null}
          {asset.priority ? <Badge tone="warn" icon={Star}>우선</Badge> : null}
          {needsConfirm ? (
            asset.personConfirmed
              ? <Badge tone="success" icon={BadgeCheck}>게시 확인됨</Badge>
              : <Badge tone="warn">확인 전 · 게시 안 됨</Badge>
          ) : null}
        </div>
        {asset.usedByPostId ? (
          <p className="text-xs text-muted-foreground">게시물 #{asset.usedByPostId}</p>
        ) : null}

        {/* 검사 사유는 격리됐을 때만 표시해 보관·통과 여부를 판단하게 한다. */}
        {blockedText ? <p className="text-xs text-destructive">{blockedText}</p> : null}
        {releasedText ? <p className="text-xs text-[var(--status-pending)]">{releasedText}</p> : null}

        {failed ? (
          <div className="rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/5 p-1.5 text-xs">
            <p className="font-semibold text-destructive">변형 실패 — {asset.variationError}</p>
            <p className="mt-0.5 text-muted-foreground">
              {asset.variationGaveUp
                ? '자동 재시도가 끝났습니다. 원본은 게시하지 않습니다. 아래에서 변형을 다시 시도하세요.'
                : '검증된 변형본이 준비될 때까지 이 사진은 게시되지 않습니다.'}
            </p>
          </div>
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

          {screenable && asset.canMosaic && asset.fullUrl ? (
            <Button
              size="sm"
              icon={Grid3x3}
              disabled={pending}
              title="이름이 보이는 곳을 골라 모자이크하고 다시 검사합니다. 원본은 media/origin/before-mosaic 에 남습니다"
              onClick={() => setMosaic(true)}
            >
              모자이크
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
          {/* 인물 사진은 사람이 확인한 변형본만 게시한다 */}
          {needsConfirm && !job ? (
            asset.personConfirmed ? (
              <Button
                size="sm"
                variant="ghost"
                icon={X}
                loading={pending}
                title="확인을 취소합니다. 이 사진은 글에 배정·게시되지 않습니다"
                onClick={() => run(() => confirmPersonAction(asset.id, false))}
              >
                확인 취소
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon={BadgeCheck}
                loading={pending}
                title="지금 변형본을 게시해도 좋다고 확인합니다. 변형본을 바꾸면 다시 확인해야 합니다"
                onClick={() => run(() => confirmPersonAction(asset.id, true))}
              >
                게시 확인
              </Button>
            )
          ) : null}
          {/* 인물 없음 사진은 AI 변형 없이 원본(메타데이터만 지운 사본)으로도 쓸 수 있다. 인물 사진은 얼굴을 바꿔 쓴다 */}
          {canVary && !job && !asset.variationUrl && asset.subject === 'scene' && !creationBlocked ? (
            <Button
              size="sm"
              variant="ghost"
              icon={ImageIcon}
              loading={pending}
              title="AI 변형 없이 이 사진을 그대로 게시용으로 씁니다. 위치·기기 정보는 지운 사본을 씁니다 (비용 없음)"
              onClick={() => run(() => applyOriginalAction(asset.id))}
            >
              원본 그대로 사용
            </Button>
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

          {/* 우선 사진 (2026-11-25 사용자) — 사진 글을 쓸 때 우선 사진부터, 먼저 누른 것부터 쓴다 */}
          {(asset.status === 'inbox' || asset.status === 'reserved') && asset.screen !== 'blocked' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={Star}
              loading={pending}
              aria-pressed={Boolean(asset.priority)}
              title={asset.priority
                ? '우선 표시를 풉니다. 다른 사진과 같은 순서로 돌아갑니다'
                : `사진 글을 쓸 때 이 사진부터 씁니다. 여러 장이면 먼저 누른 것부터 씁니다${asset.subject === 'person' && !asset.personConfirmed ? '. 인물 사진은 게시 확인을 해야 쓰입니다' : ''}`}
              onClick={() => run(() => setPriorityAction(asset.id, !asset.priority))}
            >
              {asset.priority ? '우선 해제' : '우선'}
            </Button>
          ) : null}

          {asset.status === 'inbox' && !job ? (
            <Button
              size="sm"
              variant="ghost"
              icon={BookmarkCheck}
              loading={pending}
              title="프로필 사진처럼 글 밖에서 쓴 사진을 보관한 사진으로 옮깁니다. 글에는 쓰이지 않고, 그곳에서 보관 해제할 수 있습니다"
              onClick={() => remove(() => setAsideAction(asset.id))}
            >
              보관
            </Button>
          ) : null}

          {/* 보통은 삭제함으로 옮긴다. 격리된 사진은 사람이 훑어보고 지우는 것이라 원본까지 바로 지운다 */}
          <Button
            size="sm"
            variant="destructive"
            icon={Trash2}
            loading={deleting}
            title={
              (job ? '진행 중인 변형을 끊고 ' : '') +
              (asset.screen === 'blocked'
                ? '삭제함을 거치지 않고 원본 파일까지 바로 지웁니다. 되돌릴 수 없습니다'
                : '삭제함으로 옮깁니다. 그곳에서 복원하거나 완전히 지울 수 있고, 미게시 글의 첨부는 다시 확인해야 합니다')
            }
            onClick={() =>
              remove(async () => {
                const r = asset.screen === 'blocked' ? await purgeBlockedAction([asset.id]) : await deleteAsset(asset.id)
                variation.refresh()
                return r
              }, startDelete)
            }
          >
            {asset.screen === 'blocked' ? '완전 삭제' : '삭제'}
          </Button>
        </div>
      </div>

      {zoomed && asset.fullUrl ? (
        <Overlay
          label={`${asset.filename} 크게 보기`}
          onClose={() => setZoomed(false)}
          className="cursor-zoom-out bg-black/80"
        >
          {/* 격리 사유는 크게 볼 때도 사진 아래에 둔다 (2026-11-20 사용자) */}
          <div className="flex max-h-full max-w-full flex-col items-center gap-2">
            {/* eslint-disable-next-line @next/next/no-img-element -- 서명 URL 원본을 그대로 띄운다 */}
            <img
              src={asset.fullUrl}
              alt={asset.filename}
              className="min-h-0 max-h-full max-w-full rounded-[var(--radius-md)] object-contain"
            />
            {blockedText ? (
              <p className="max-w-3xl shrink-0 rounded-[var(--radius-md)] bg-card px-3 py-2 text-xs text-destructive">{blockedText}</p>
            ) : null}
            {releasedText ? (
              <p className="max-w-3xl shrink-0 rounded-[var(--radius-md)] bg-card px-3 py-2 text-xs text-[var(--status-pending)]">{releasedText}</p>
            ) : null}
          </div>
        </Overlay>
      ) : null}

      {mosaic && asset.fullUrl ? (
        <MosaicDialog
          assetId={asset.id}
          filename={asset.filename}
          imageUrl={asset.fullUrl}
          reason={asset.screenReason}
          onDone={(r) => { setMosaic(false); setResult({ at: Date.now(), r }) }}
          onClose={() => setMosaic(false)}
        />
      ) : null}

      {compare && asset.variationUrl && asset.fullUrl && asset.activeVariantId !== null ? (
        <CompareDialog
          assetId={asset.id}
          filename={asset.filename}
          originalUrl={asset.fullUrl}
          variationUrl={asset.variationUrl}
          activeVariantId={asset.activeVariantId}
          variants={asset.variants}
          job={job}
          elapsedSec={variation.elapsedSec}
          refineBlocked={creationBlocked}
          blockedText={blockedText}
          releasedText={releasedText}
          onQueued={variation.refresh}
          onClose={() => setCompare(false)}
        />
      ) : null}
    </li>
  )
}

/**
 * 라이브러리 밖(보관한 사진)에서 같은 원본·변형 대조 창을 연다 (2026-11-17 사용자: 보관함도 라이브러리와 똑같이).
 */
export function VariantCompare(props: {
  assetId: number
  filename: string
  originalUrl: string
  variationUrl: string
  activeVariantId: number
  variants: VariantView[]
  refineBlocked: string | null
  onClose: () => void
}) {
  const variation = useVariationJob(props.assetId)
  return <CompareDialog {...props} job={variation.job} elapsedSec={variation.elapsedSec} onQueued={variation.refresh} />
}

/**
 * 원본 vs 변형 대조. 인물 사진은 얼굴이 페르소나 얼굴로 제대로 바뀌었는지 사람이 직접 확인해야 하므로 나란히 크게 보여 준다
 * (겹쳐 놓는 슬라이더보다 차이 판단이 쉽다). 아래 줄은 이 사진의 변형 결과 전부이고, 누르면
 * 그 결과가 등록된 변형본이 된다. 마음에 안 드는 부분은 수정 요청을 적어 등록된 변형본에서
 * 다시 만든다 — 결과는 줄 끝에 붙고 바로 등록된다.
 */
function CompareDialog({
  assetId,
  filename,
  originalUrl,
  variationUrl,
  activeVariantId,
  variants,
  job,
  elapsedSec,
  refineBlocked,
  blockedText = null,
  releasedText = null,
  onQueued,
  onClose,
}: {
  assetId: number
  filename: string
  originalUrl: string
  variationUrl: string
  activeVariantId: number
  variants: VariantView[]
  job: VariationJobView | null
  elapsedSec: number
  refineBlocked: string | null
  /** 격리된 사진이면 '격리: 사유' — 비교 창 아래에도 보인다 (2026-11-20 사용자) */
  blockedText?: string | null
  /** 격리를 풀어 준 사진이면 '격리 이력: 사유' (2026-11-23 사용자) */
  releasedText?: string | null
  onQueued: () => void
  onClose: () => void
}) {
  const [guide, setGuide] = useState('')
  // 고른 결과는 등록본이 바뀌어 새 props 가 올 때까지 유지한다. 액션 응답 직후 지우면 새 props 가
  // 오기 전 한 프레임 동안 이전 등록본이 다시 보여 1→2→1 로 깜빡인다.
  const [pick, setPick] = useState<{ id: number; from: number } | null>(null)
  const [message, setMessage] = useState<(ActionResult & { at: number }) | null>(null)
  const [selecting, startSelect] = useTransition()
  const [queueing, startQueue] = useTransition()
  const variation = useVariationJob(assetId)
  const shownId = pick && pick.from === activeVariantId ? pick.id : activeVariantId
  const index = variants.findIndex((v) => v.id === shownId)
  const shown = index >= 0 ? variants[index] : null
  const shownUrl = shown?.url ?? variationUrl
  const busy = Boolean(job) || selecting || queueing
  // 요청 응답과 대기열의 완료 결과 중 나중 것을 보여 준다
  const recent = variation.recent && (!message || variation.recent.at > message.at) ? variation.recent : message
  const numberOf = (id: number | null) => {
    const i = variants.findIndex((v) => v.id === id)
    return i >= 0 ? i + 1 : null
  }
  const fullUrls = variants.map((v) => v.url ?? '').join('\n')
  // 결과를 번갈아 누를 때 큰 이미지를 그때 받지 않도록 미리 받아 둔다
  useEffect(() => {
    for (const url of fullUrls.split('\n')) {
      if (!url) continue
      const img = new window.Image()
      img.src = url
      img.decode?.().catch(() => {})
    }
  }, [fullUrls])

  function choose(id: number) {
    if (busy || id === activeVariantId) return
    setPick({ id, from: activeVariantId })
    startSelect(async () => {
      const r = await selectVariant(assetId, id)
      setMessage({ ...r, at: Date.now() })
      if (!r.ok) setPick(null)
    })
  }

  function submit() {
    const text = guide.trim()
    if (!text || busy || refineBlocked) return
    startQueue(async () => {
      const r = await refineVariation(assetId, activeVariantId, text)
      setMessage({ ...r, at: Date.now() })
      if (r.ok) setGuide('')
      onQueued()
    })
  }

  return (
    <Overlay label={`${filename} 원본과 변형 비교`} onClose={onClose}>
      <div
        className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <p className="truncate font-mono text-xs">{filename}</p>
          <div className="flex shrink-0 items-center gap-1">
            {shown?.downloadUrl ? (
              <DownloadButton
                href={shown.downloadUrl}
                filename={shown.downloadName}
                icon={Download}
                title="줄이지 않은 변형본 파일을 그대로 받습니다"
              >
                결과 {index + 1} 다운로드
              </DownloadButton>
            ) : null}
            <Button size="sm" variant="ghost" icon={X} onClick={onClose}>
              닫기
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-3 overflow-auto p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <figure className="m-0">
              <figcaption className="mb-1 text-xs font-semibold text-muted-foreground">원본 (참고용, 게시 안 함)</figcaption>
              {/* eslint-disable-next-line @next/next/no-img-element -- 서명 URL 이고 크기가 가변이라 next/image 최적화가 무의미하다 */}
              <img src={originalUrl} alt={`${filename} 원본`} className="max-h-[60vh] w-full rounded-[var(--radius-md)] object-contain" />
            </figure>
            <figure className="m-0">
              <figcaption className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                등록된 변형본{index >= 0 ? ` · 결과 ${index + 1}/${variants.length}` : ''}
                {selecting ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
              </figcaption>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={shownUrl} alt={`${filename} 변형`} className="max-h-[60vh] w-full rounded-[var(--radius-md)] object-contain" />
              {/* 모든 결과의 설명을 한 칸에 겹쳐 두고 지금 것만 보인다 — 칸 높이가 가장 긴 설명에 맞춰
                  고정돼, 결과를 번갈아 눌러도 전체 문장을 보여 주면서 창이 흔들리지 않는다. */}
              <div className="mt-1 grid text-xs text-muted-foreground">
                {(shown ? variants : [null]).map((v) => (
                  <p key={v?.id ?? 'none'} className={`m-0 [grid-area:1/1] ${v && v.id !== shown?.id ? 'invisible' : ''}`}>
                    {v?.guide ? `결과 ${numberOf(v.parentId) ?? '?'}에 수정 요청: ${v.guide}` : '원본에서 만든 변형입니다.'}
                  </p>
                ))}
              </div>
            </figure>
          </div>

          {variants.length > 1 || job ? (
            <div>
              <p className="mb-1 text-xs font-semibold text-muted-foreground">
                변형 결과 {variants.length}개 — 누르면 그 결과를 등록합니다
              </p>
              <ul className="flex gap-2 overflow-x-auto pb-1">
                {variants.map((v, i) => {
                  const active = v.id === shownId
                  return (
                    <li key={v.id} className="shrink-0">
                      <button
                        type="button"
                        aria-label={`결과 ${i + 1}${v.id === activeVariantId ? ' (등록됨)' : ''}`}
                        aria-pressed={v.id === activeVariantId}
                        title={v.guide ? `${i + 1}. ${v.guide} (${v.when})` : `${i + 1}. 원본에서 만든 변형 (${v.when})`}
                        // 고르는 중에는 흐리게 하지 않는다 — 누를 때마다 줄 전체가 깜빡인다. 중복 선택은 choose 가 막는다.
                        disabled={(Boolean(job) || queueing) && v.id !== activeVariantId}
                        onClick={() => choose(v.id)}
                        className={`relative block h-20 w-20 overflow-hidden rounded-[var(--radius-md)] border-2 bg-muted transition-[border-color,opacity] disabled:cursor-not-allowed disabled:opacity-60 ${
                          active ? 'border-primary' : 'border-transparent hover:border-border'
                        }`}
                      >
                        {v.thumbUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={v.thumbUrl} alt="" className="h-full w-full object-cover" />
                        ) : null}
                        <span className="tnum absolute top-0.5 left-0.5 rounded bg-black/60 px-1 text-[10px] font-semibold text-white">
                          {i + 1}
                        </span>
                      </button>
                    </li>
                  )
                })}
                {job ? (
                  <li className="shrink-0">
                    <div className="flex h-20 w-20 flex-col items-center justify-center gap-1 rounded-[var(--radius-md)] border-2 border-dashed border-primary text-center text-[11px] text-primary">
                      <Loader2 size={16} className={job.state === 'running' ? 'animate-spin' : ''} aria-hidden />
                      <span className="tnum">{job.state === 'running' ? `${elapsedSec}초` : `대기 ${job.position}`}</span>
                    </div>
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}

          <form
            className="flex flex-col gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              submit()
            }}
          >
            <label htmlFor={`refine-${assetId}`} className="text-xs font-semibold">
              수정 요청 — 등록된 변형본(결과 {numberOf(activeVariantId) ?? '?'})에서 이 부분만 고칩니다
            </label>
            <Textarea
              id={`refine-${assetId}`}
              rows={3}
              maxLength={REFINE_GUIDE_MAX}
              value={guide}
              onChange={(e) => setGuide(e.target.value)}
              placeholder="예: 왼쪽 액자를 바다 풍경화로 바꿔 주세요. 스카프 매듭 모양은 그대로 두세요."
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                icon={Wand2}
                loading={queueing}
                disabled={!guide.trim() || busy || Boolean(refineBlocked)}
                title={refineBlocked ?? '대기열에 넣습니다. 1장에 약 2분·약 $0.26 이 듭니다'}
              >
                추가 변형
              </Button>
              <span className="text-xs text-muted-foreground">
                {job
                  ? job.state === 'running'
                    ? `${job.refine ? '추가 변형' : '변형'} 중 ${elapsedSec}초 — 보통 2분 걸리고, 끝나면 바로 등록됩니다`
                    : `대기 ${job.position}번째 — 앞 작업이 끝나면 시작합니다`
                  : refineBlocked ?? '1장에 약 2분·약 $0.26. 결과는 위 줄에 추가되고 바로 등록됩니다.'}
              </span>
            </div>
            <p className={`min-h-4 text-xs ${recent?.ok === false ? 'text-destructive' : 'text-muted-foreground'}`}>{recent?.message}</p>
          </form>
        </div>
        {blockedText ? <p className="border-t border-border px-3 py-2 text-xs text-destructive">{blockedText}</p> : null}
        {releasedText ? <p className="border-t border-border px-3 py-2 text-xs text-[var(--status-pending)]">{releasedText}</p> : null}
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          얼굴이 페르소나 얼굴이 아니거나 체형·옷차림이 바뀌었다면 다른 결과를 고르거나 수정 요청으로 고치세요. 등록된 변형본을 바꾸면
          이 사진이 붙은 미게시 글은 다시 확인해야 합니다. 원본은 게시하지 않습니다.
        </p>
      </div>
    </Overlay>
  )
}

const AI_LOOK_LABEL = {
  retrying: { text: 'AI 티 · 다시 만드는 중', color: 'var(--status-pending)' },
  fixed: { text: 'AI 티 → 다시 만들어 해결', color: 'var(--status-published)' },
  failed: { text: 'AI 티', color: 'var(--c-destructive)' },
} as const

/** 사진 위에 붙는 'AI 티' 표시 — 검사가 변형본에서 AI 로 만든 티를 찾았던 사진 (2026-11-10 사용자) */
function AiLookLabel({ aiLook }: { aiLook: NonNullable<AssetView['aiLook']> }) {
  const label = AI_LOOK_LABEL[aiLook.state]
  return (
    <span title={aiLook.reason ? `검사가 찾은 AI 티: ${aiLook.reason}` : undefined}
      className="absolute top-1.5 left-1.5 z-10 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[11px] font-bold text-white shadow-[var(--shadow-sm)]"
      style={{ background: label.color }}>
      {label.text}
    </span>
  )
}
