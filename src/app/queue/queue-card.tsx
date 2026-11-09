'use client'

import { useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { ArrowUpRight, Ban, Check, Pencil, RefreshCw, Send, Trash2, X } from 'lucide-react'
import { Alert, Card, StatusBadge } from '@/components/ui'
import { Button, IconButton } from '@/components/button'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { PostEditor } from '@/components/post-editor'
import { useElapsed } from '@/components/use-elapsed'
import { Input } from '@/components/form'
import { MediaStrip } from '@/components/media-strip'
import { PublishCountdown } from '@/components/publish-countdown'
import type { PublishEta } from '@/lib/services/background-work'
import { MEDIA_TYPE_LABEL, POST_TYPE_LABEL, recordHref } from '@/lib/status'
import type { PostMediaView } from '@/lib/media/post-preview'
import type { PostRow } from '@/lib/services/queue'
import type { VoiceKey } from '@/lib/services/voice'
import type { FeedbackView } from '@/lib/services/post-feedback'
import { FeedbackControls } from './feedback-controls'
import { approveVariantAction, deleteVariantAction, regenerateAction } from './actions'
import { regenerateReplyAction } from '../replies/actions'
import {
  approveAction,
  cancelPublishAction,
  discardAction,
  publishNowAction,
  rejectAction,
  type ActionResult,
} from '../posts/actions'

/** 글의 결 라벨 — 서버의 ANGLES 와 같은 키. 어떤 지시로 쓴 글인지 큐에서 바로 보인다. */
const ANGLE_LABEL: Record<string, string> = {
  free: '자유롭게',
  question: '질문',
  daily: '일상 기록',
  struggle: '솔직한 어려움',
  tip: '내가 써 본 방법',
  progress: '변화 기록',
}

/** 말투 라벨 — 서버의 VOICES 와 같은 키. 어떤 말투로 쓴 글인지 승인 전에 보인다. */
const VOICE_LABEL: Record<string, string> = {
  chat: '친구한테 말하듯',
  casual: '혼잣말·감탄',
  scene: '장면을 그리듯',
}

/**
 * "다시 생성" 옆의 말투 선택.
 *
 * 말투가 마음에 안 들어서 다시 누르는 경우가 대부분이라, 같은 말투로 또 쓰게 하면
 * 몇 번을 눌러도 비슷한 글이 나온다. 비워 두면 기존 말투를 유지한다.
 */
const VOICE_CHOICES = [
  { value: '', label: '말투 유지' },
  { value: 'chat', label: '친구한테 말하듯' },
  { value: 'casual', label: '혼잣말·감탄' },
  { value: 'scene', label: '장면을 그리듯' },
] as const

export function QueueCard({
  post,
  media,
  canPublish,
  scheduledLabel,
  context,
  threadsHref = null,
  publishEta = null,
  variant = null,
  feedback,
}: {
  post: PostRow
  /** 이 글과 함께 올라갈 사진·영상 */
  media: PostMediaView[]
  canPublish: boolean
  /** 서버에서 KST로 포맷한 문구 — 클라이언트에서 다시 계산하지 않는다 */
  scheduledLabel: string
  /** 본문 위에 보여 줄 맥락 — 답글이면 어느 댓글에 다는 답인지 */
  context?: ReactNode
  /** 승인 전에 Threads에서 답할 댓글을 확인하는 링크 */
  threadsHref?: string | null
  /** 게시 대기열 — 언제 올라갈지 (없으면 대기열에 없다) */
  publishEta?: PublishEta | null
  /**
   * 같은 주제를 스타일만 바꿔 쓴 글 — '승인'·'바로 게시' 를 누르면 사진이 이 글로 옮겨 오고
   * 같은 주제의 나머지는 지워진다. ready 는 묶음을 다 만들었는지
   */
  variant?: { styleName: string | null; styleDescription: string | null; ready: boolean; errorShownAbove?: boolean } | null
  feedback?: FeedbackView
}) {
  const { notify } = useActionNotice()
  const [pending, startTransition] = useTransition()
  // 재생성은 30~60초 걸려서 다른 버튼과 로딩 표시를 공유하면 안 된다 —
  // 어느 작업이 돌고 있는지 화면에서 구분돼야 한다.
  const [regenerating, startRegenerate] = useTransition()
  // 재생성도 30~60초 걸린다 — 스피너만으로는 멈춘 것과 구분되지 않는다
  // 다시 생성은 서버가 뒤에서 한다 — 버튼은 바로 끝나고, 글의 생성 표시가 남아 있는 동안 '생성 중' 이다
  const generating = regenerating || Boolean(post.generation_token)
  const regenSec = useElapsed(generating, post.generation_started_at)
  const [result, setResult] = useState<ActionResult | null>(null)
  const [editing, setEditing] = useState(false)
  // 재생성 시 바꿀 말투. '' 면 기존 말투를 그대로 쓴다.
  const [nextVoice, setNextVoice] = useState('')
  // 거절(답글)·삭제(글) 사유 입력칸이 열려 있는지. 사유는 선택이라 비운 채 눌러도 된다.
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  // 삭제·거절은 누르는 즉시 카드를 감춘다 — 서버가 큐 전체를 다시 그리는 동안 기다리지 않게. 실패하면 되살리고 이유만 알린다
  const [removed, setRemoved] = useState(false)
  const needsConfirmation = Boolean(post.publication_uncertain || (post.threads_container_id && !post.container_fingerprint))
  const editable = ['draft', 'pending', 'approved', 'failed', 'rejected'].includes(post.status)
  // 서버가 뒤에서 올리는 중이다 — 이 카드만 기다리고 다른 카드는 그대로 쓴다
  const eta: PublishEta | null = publishEta ?? (post.publish_requested_at || post.status === 'publishing' ? { at: null, exact: false, started: post.status === 'publishing' || !publishEta, ahead: 0 } : null)
  const publishQueued = eta !== null
  const busy = pending || regenerating || Boolean(post.generation_token) || needsConfirmation || !editable || publishQueued
  // 답글은 댓글에 맞춰 새로 쓴다 — 말투 선택은 글에만 있다. 거절은 "이 댓글엔 답하지 않는다" 는 뜻이다.
  const isReply = post.type === 'reply'
  // 스타일 글은 사진을 첫 글이 들고 있어 따로 다시 쓰면 사진 없이 쓰게 된다 — 고친다면 '수정' 으로
  // 쿠팡글은 상품과 글이 한 벌이라 쿠팡 메뉴에서 '다른 상품으로' 로 다시 고른다
  const canRegenerate = (post.type === 'post' && !variant && post.kind !== 'coupang') || isReply

  async function report(fn: () => Promise<ActionResult>) {
    let result: ActionResult
    try { result = await fn() }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    setResult(result)
    notify({ postId: post.id, ...result })
  }

  function run(fn: () => Promise<ActionResult>) {
    if (busy || editing) return
    startTransition(() => report(fn))
  }

  function remove(fn: () => Promise<ActionResult>) {
    if (busy || editing) return
    setRemoved(true)
    startTransition(async () => {
      let result: ActionResult
      try { result = await fn() }
      catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
      if (!result.ok) {
        setRemoved(false)
        setResult(result)
        notify({ postId: post.id, ...result })
      }
    })
  }

  const empty = !post.text
  const mocked = post.generated_by === 'mock'
  const angleLabel = post.angle ? ANGLE_LABEL[post.angle] : null
  const voiceLabel = post.voice ? VOICE_LABEL[post.voice] : null

  if (removed) return null

  return (
    <Card as="article" className={variant ? 'flex h-full flex-col p-3' : ''}>
      {variant ? (
        // 스타일 글은 스타일 이름만 — 상태·결·태그·예약·기록 링크는 주제 머리나 다른 화면에 있다
        <p className="mb-1.5 text-[15px] font-semibold text-primary" title={variant.styleDescription ?? undefined}>{variant.styleName ?? '스타일'}</p>
      ) : (
      <>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <StatusBadge status={post.status} />
        <span className="text-xs text-muted-foreground">
          {POST_TYPE_LABEL[post.type]} · {MEDIA_TYPE_LABEL[post.media_type]}
        </span>
        {angleLabel ? (
          <span className="rounded-full border border-border px-2 py-0.5 text-[13px] text-muted-foreground">
            {angleLabel}
          </span>
        ) : null}
        {voiceLabel ? (
          <span className="rounded-full border border-border px-2 py-0.5 text-[13px] text-muted-foreground">
            {voiceLabel}
          </span>
        ) : null}
        {post.topic_tag ? (
          <span className="rounded-full bg-muted px-2 py-0.5 text-[13px] text-muted-foreground">
            #{post.topic_tag}
          </span>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground">{scheduledLabel}</span>
      </div>
      <div className="mb-2 flex gap-2 text-xs">
        <Link href={recordHref(post)} className="text-primary underline">{isReply ? '답글' : '게시물'} #{post.id} 기록</Link>
        {post.parent_post_id ? <Link href={`/posts?post=${post.parent_post_id}#post-${post.parent_post_id}`} className="text-primary underline">원글 확인</Link> : null}
      </div>
      </>
      )}
      {context}

      {mocked ? (
        <div className="mb-2">
          <Alert tone="warn" title="목업 문장입니다">
            Claude 키가 없을 때 생성된 자리표시 문장입니다. 그대로 게시하지 말고 다시 생성하거나
            직접 고쳐 주세요.
          </Alert>
        </div>
      ) : null}

      {needsConfirmation ? (
        <div className="mb-2">
          <Alert tone="warn" title="게시 결과 확인이 필요합니다">
            중복 게시를 막기 위해 작업을 중단했습니다. 게시물 기록에서 본문·첨부를 확인하고 실제 게시 기록을 연결하세요. 찾지 못했으면 재게시하지 마세요.
          </Alert>
        </div>
      ) : null}
      {post.generation_token ? (
        <p aria-live="polite" className="mb-2 text-xs text-muted-foreground">
          본문을 생성 중입니다. 완료 후 새 내용을 확인하고 승인해 주세요.
        </p>
      ) : null}
      {post.error && !variant?.errorShownAbove ? (
          <div className="mb-2"><Alert tone="warn" title={post.error.includes('Claude invalid_output:') ? '이전 생성 실패 기록' : undefined}>
            {post.error}
            {post.error.includes('review_reason') && post.error.includes('200') ? (
              <p className="mt-1">검토 사유 길이 오류의 처리 방식은 수정됐습니다. 이 초안은 이전 실패 기록으로 남아 있으므로 다시 생성하거나 직접 작성해 주세요.</p>
            ) : null}
          </Alert></div>
      ) : null}
      {post.publish_error && !publishQueued ? (
        <div className="mb-2"><Alert tone="warn" title="게시하지 못했습니다">{post.publish_error}</Alert></div>
      ) : null}

      {editing ? (
        <PostEditor post={post} onDone={() => setEditing(false)} disabled={busy} />
      ) : (
        <>
          {/* 모델이 본문을 쓰기 전에 적은 한 줄. 이게 시시하면 본문도 시시해서,
              전문을 다 읽지 않고도 거절할지 판단할 수 있다. */}
          {post.point && !variant ? (
            <p className="mb-2 border-l-2 border-border pl-2 text-[13px] text-muted-foreground">
              한 줄 요약 · {post.point}
            </p>
          ) : null}
          <p className="text-[15px] whitespace-pre-wrap">
            {post.text || (
              <span className="text-muted-foreground">
                {post.error ? '본문 생성에 실패한 초안입니다. 다시 생성하거나 직접 작성해 주세요.'
                  : post.generation_token ? '본문을 생성하고 있습니다.'
                    : post.scheduled_at ? '아직 본문이 생성되지 않은 예약 슬롯입니다.' : '아직 작성된 본문이 없습니다.'}
              </span>
            )}
          </p>
          {media.length > 0 ? (
            <div className="mt-2">
              <MediaStrip items={media} />
            </div>
          ) : post.media_type !== 'TEXT' && !variant ? (
            // 미리보기 실패와 "아직 안 붙었다" 를 구분해 준다 — 첨부 없이 승인하면 게시가 실패한다
            <p className="mt-2 text-[13px] text-muted-foreground">
              {MEDIA_TYPE_LABEL[post.media_type]} 글인데 첨부된 파일이 없습니다.
            </p>
          ) : null}

          {post.link_attachment ? (
            <p className="mt-1 break-all font-mono text-[13px] text-muted-foreground">
              링크 {post.link_attachment}
            </p>
          ) : null}

          {/* 스타일 글은 옆 카드와 높이를 맞추고 버튼을 아래에 붙인다 */}
          <div className={`flex flex-wrap gap-1.5 ${variant ? "mt-auto pt-3" : "mt-3"}`}>
            {variant ? (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  icon={Check}
                  loading={pending}
                  disabled={empty || busy || !variant.ready}
                   title={variant.ready ? '이 스타일로 승인합니다. 사진은 이 글로 옮기고, 같은 주제의 다른 스타일은 지웁니다' : '이 주제의 작성이 끝나면 고를 수 있습니다'}
                  onClick={() => run(() => approveVariantAction(post.id, false))}
                >
                  승인
                </Button>
                <Button
                  size="sm"
                  icon={Send}
                  loading={pending}
                  disabled={empty || !canPublish || busy || !variant.ready}
                  title={canPublish ? '이 스타일로 정하고 게시 대기열에 넣습니다. 같은 주제의 다른 스타일은 지웁니다' : '토큰을 먼저 등록하세요'}
                  onClick={() => run(() => approveVariantAction(post.id, true))}
                >
                  바로 게시
                </Button>
              </>
            ) : null}
            {variant ? null : <Button
              size="sm"
              variant="primary"
              icon={Check}
              loading={pending}
              disabled={empty || busy}
              title={empty ? '본문이 없어 승인할 수 없습니다' : '승인 후 예약·시간·하루 상한·간격 조건에 맞을 때 게시합니다'}
              onClick={() => run(() => approveAction(post.id, post.content_revision))}
            >
              승인
            </Button>}
            {variant ? null : eta ? (
              // 대기 중인 카드는 다른 버튼이 잠겨도 취소는 된다 — run() 의 busy 검사를 거치지 않는다
              <PublishCountdown eta={eta} busy={pending} onCancel={() => startTransition(() => report(() => cancelPublishAction(post.id)))} />
            ) : (
              <Button
                size="sm"
                icon={Send}
                loading={pending}
                disabled={empty || !canPublish || busy}
                title={canPublish ? (isReply ? '게시 대기열에 넣습니다. 답글은 앞 답글과 1~3분 간격을 두고 올라갑니다' : '게시 대기열에 넣고 차례가 되면 바로 올립니다') : '토큰을 먼저 등록하세요'}
                onClick={() => run(() => publishNowAction(post.id, post.content_revision))}
              >
                바로 게시
              </Button>
            )}
            {variant ? (
              // 좁은 카드에서 버튼이 한 줄에 들어가게 아이콘만 둔다 (이름은 마우스를 올리면 보인다)
              <IconButton icon={Pencil} label="수정" disabled={busy} onClick={() => setEditing(true)} className="border-border" />
            ) : (
              <Button size="sm" icon={Pencil} disabled={busy} onClick={() => setEditing(true)}>
                수정
              </Button>
            )}
            {variant ? null : (
            <>
            <Button
              size="sm"
              icon={RefreshCw}
              loading={generating}
              disabled={busy || editing || rejecting || !canRegenerate}
              title={
                isReply
                  ? '같은 댓글에 답글 초안을 새로 만듭니다 (30~60초). 지금 초안은 취소됩니다'
                  : empty
                    ? 'AI로 본문을 생성합니다 (30~60초)'
                    : '같은 미디어로 본문만 다시 씁니다 (30~60초)'
              }
              onClick={() =>
                startRegenerate(async () => {
                  let r: ActionResult
                  try {
                    r = await (isReply
                      ? regenerateReplyAction(post.id, post.content_revision)
                      : regenerateAction(post.id, {
                        voice: nextVoice === '' ? undefined : (nextVoice as VoiceKey),
                        expectedRevision: post.content_revision,
                      }))
                  } catch { r = { ok: false, message: ACTION_NETWORK_ERROR } }
                  // 시작한 것은 카드의 '생성 중' 이 보여 준다 — 알림은 실패만
                  setResult(r.ok ? null : r)
                  if (!r.ok) notify({ postId: post.id, ...r })
                })
              }
              className="tnum"
            >
              {generating ? `생성 중… ${regenSec}초` : empty ? 'AI 생성' : '다시 생성'}
            </Button>
            {isReply ? null : (
              <select
                aria-label="다시 생성할 때 쓸 말투"
                value={nextVoice}
                onChange={(e) => setNextVoice(e.target.value)}
                disabled={busy || editing || rejecting || post.type !== 'post'}
                className="min-h-[36px] cursor-pointer rounded-[var(--radius-md)] border border-border bg-card px-2 text-[13px] text-muted-foreground disabled:opacity-60"
              >
                {VOICE_CHOICES.map((v) => (
                  <option key={v.value} value={v.value}>
                    {v.label}
                  </option>
                ))}
              </select>
            )}
            </>
            )}
            {/* 답글은 '거절' (그 댓글은 응답 거절로 간다), 글은 '삭제' (바로 지운다) */}
            {variant ? (
              <IconButton icon={Trash2} label="삭제" disabled={busy} onClick={() => setRejecting((v) => !v)} aria-expanded={rejecting} />
            ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={isReply ? Ban : Trash2}
              loading={pending}
              disabled={busy}
              title={isReply
                ? '이 댓글에는 답글을 달지 않습니다 (응답 안 함). 사유를 적으면 다음 답글 초안에 반영됩니다 (선택)'
                : '이 글을 바로 지웁니다. 사유를 적으면 다음 글을 쓸 때 참고하고, 비우면 아무 데도 남기지 않습니다'}
              onClick={() => setRejecting((v) => !v)}
            >
              {isReply ? '거절' : '삭제'}
            </Button>
            )}
            {threadsHref ? (
              <a href={threadsHref} target="_blank" rel="noreferrer noopener"
                title="승인·게시 전에 Threads에서 답할 댓글을 확인합니다. 댓글 링크가 없으면 원글을 엽니다."
                className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[var(--radius-md)] border border-border bg-card px-2.5 text-xs font-semibold text-foreground hover:bg-muted md:min-h-[32px]">
                Threads에서 열기<ArrowUpRight size={13} aria-hidden />
              </a>
            ) : null}
          </div>

          {/* 피드백은 승인·게시 버튼 아래 — 버튼이 피드백 패널에 밀려 내려가지 않게 (2026-11-09 검토) */}
          {post.type === 'post' && !empty && !mocked ? <FeedbackControls postId={post.id} revision={post.content_revision}
            disabled={busy || editing || (variant !== null && !variant.ready)} initial={feedback} /> : null}

          {rejecting ? (
            // 사유를 적을 자리. 비워도 거절된다 — 사유는 "왜 이 글이 아닌지" 를 모델에게
            // 알려 주는 용도라, 이 사람이 회사에 안 다닌다는 식의 사실을 적으면 다음 글부터 반영된다.
            <form
              className="mt-2 flex flex-wrap items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                remove(() => isReply
                  ? rejectAction(post.id, reason, post.content_revision)
                  : variant
                    ? deleteVariantAction(post.id, reason)
                    : discardAction(post.id, reason, post.content_revision))
              }}
            >
              <Input
                aria-label={isReply ? '거절 사유 (선택)' : '삭제 사유 (선택)'}
                autoFocus
                value={reason}
                disabled={busy}
                maxLength={300}
                onChange={(e) => setReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRejecting(false)
                }}
                placeholder={isReply ? '왜 거절하는지 (선택) — 예: 너무 길고 설명조라서' : variant ? '사유 (선택)' : '왜 지우는지 (선택) — 적으면 다음 글에 참고합니다. 예: 퇴사했는데 회사 이야기라서'}
                className="min-w-0 flex-1 basis-60"
              />
              <Button type="submit" size="sm" variant="destructive" icon={isReply ? Ban : Trash2} loading={pending} disabled={busy}>
                {isReply ? (reason.trim() ? '사유와 함께 거절' : '거절') : (reason.trim() ? '사유와 함께 삭제' : '삭제')}
              </Button>
              <Button size="sm" variant="ghost" type="button" icon={X} onClick={() => setRejecting(false)}>
                취소
              </Button>
            </form>
          ) : null}

          {rejecting && isReply ? (
            <p className="mt-1 text-xs text-muted-foreground">
              거절하면 이 댓글은 &apos;응답 안 함&apos;으로 옮겨 답글을 달지 않습니다. 초안만 바꾸려면 &apos;다시 생성&apos;이나 &apos;수정&apos;을 쓰세요.
            </p>
          ) : null}
          {rejecting && !isReply && !variant ? (
            <p className="mt-1 text-xs text-muted-foreground">
              사유를 적으면 다음 글을 쓸 때 참고합니다.
            </p>
          ) : null}

          {generating && !post.generation_token ? (
            <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
              {isReply ? '댓글에 맞는 답글을 새로 쓰는 중입니다.' : '본문을 쓰는 중입니다.'} 보통 30~60초 걸립니다.
            </p>
          ) : null}
        </>
      )}

      {result && !result.ok ? (
        <div className="mt-2">
          <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
        </div>
      ) : null}
    </Card>
  )
}
