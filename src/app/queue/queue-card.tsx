'use client'

import { useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { Ban, Check, Pencil, RefreshCw, Send, X } from 'lucide-react'
import { Alert, Card, StatusBadge } from '@/components/ui'
import { Button } from '@/components/button'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { PostEditor } from '@/components/post-editor'
import { useElapsed } from '@/components/use-elapsed'
import { Input } from '@/components/form'
import { MediaStrip } from '@/components/media-strip'
import { MEDIA_TYPE_LABEL, POST_TYPE_LABEL } from '@/lib/status'
import type { PostMediaView } from '@/lib/media/post-preview'
import type { PostRow } from '@/lib/services/queue'
import type { VoiceKey } from '@/lib/services/voice'
import { regenerateAction } from './actions'
import { regenerateReplyAction } from '../replies/actions'
import {
  approveAction,
  publishNowAction,
  rejectAction,
  type ActionResult,
} from '../posts/actions'

/** 글의 결 라벨 — 서버의 ANGLES 와 같은 키. 어떤 지시로 쓴 글인지 큐에서 바로 보인다. */
const ANGLE_LABEL: Record<string, string> = {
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
}: {
  post: PostRow
  /** 이 글과 함께 올라갈 사진·영상 */
  media: PostMediaView[]
  canPublish: boolean
  /** 서버에서 KST로 포맷한 문구 — 클라이언트에서 다시 계산하지 않는다 */
  scheduledLabel: string
  /** 본문 위에 보여 줄 맥락 — 답글이면 어느 댓글에 다는 답인지 */
  context?: ReactNode
}) {
  const { notify } = useActionNotice()
  const [pending, startTransition] = useTransition()
  // 재생성은 30~60초 걸려서 다른 버튼과 로딩 표시를 공유하면 안 된다 —
  // 어느 작업이 돌고 있는지 화면에서 구분돼야 한다.
  const [regenerating, startRegenerate] = useTransition()
  // 재생성도 30~60초 걸린다 — 스피너만으로는 멈춘 것과 구분되지 않는다
  const regenSec = useElapsed(regenerating)
  const [result, setResult] = useState<ActionResult | null>(null)
  const [editing, setEditing] = useState(false)
  // 재생성 시 바꿀 말투. '' 면 기존 말투를 그대로 쓴다.
  const [nextVoice, setNextVoice] = useState('')
  // 거절 사유 입력칸이 열려 있는지. 사유는 선택이라 비운 채 거절해도 된다.
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const needsConfirmation = Boolean(post.publication_uncertain || (post.threads_container_id && !post.container_fingerprint))
  const editable = ['draft', 'pending', 'approved', 'failed', 'rejected'].includes(post.status)
  const busy = pending || regenerating || Boolean(post.generation_token) || needsConfirmation || !editable
  // 답글은 댓글에 맞춰 새로 쓴다 — 말투 선택은 글에만 있다. 거절은 "이 댓글엔 답하지 않는다" 는 뜻이다.
  const isReply = post.type === 'reply'
  const canRegenerate = post.type === 'post' || isReply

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

  const empty = !post.text
  const mocked = post.generated_by === 'mock'
  const angleLabel = post.angle ? ANGLE_LABEL[post.angle] : null
  const voiceLabel = post.voice ? VOICE_LABEL[post.voice] : null

  return (
    <Card as="article">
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
        <Link href={`/posts?post=${post.id}#post-${post.id}`} className="text-primary underline">게시물 #{post.id} 기록</Link>
        {post.parent_post_id ? <Link href={`/posts?post=${post.parent_post_id}#post-${post.parent_post_id}`} className="text-primary underline">원글 확인</Link> : null}
      </div>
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
      {post.error ? (
        <div className="mb-2"><Alert tone="warn">{post.error}</Alert></div>
      ) : null}

      {editing ? (
        <PostEditor post={post} onDone={() => setEditing(false)} disabled={busy} />
      ) : (
        <>
          {/* 모델이 본문을 쓰기 전에 적은 한 줄. 이게 시시하면 본문도 시시해서,
              전문을 다 읽지 않고도 거절할지 판단할 수 있다. */}
          {post.point ? (
            <p className="mb-2 border-l-2 border-border pl-2 text-[13px] text-muted-foreground">
              한 줄 요약 · {post.point}
            </p>
          ) : null}
          <p className="text-[15px] whitespace-pre-wrap">
            {post.text || (
              <span className="text-muted-foreground">
                아직 본문이 생성되지 않은 예약 슬롯입니다.
              </span>
            )}
          </p>
          {media.length > 0 ? (
            <div className="mt-2">
              <MediaStrip items={media} />
            </div>
          ) : post.media_type !== 'TEXT' ? (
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

          <div className="mt-3 flex flex-wrap gap-1.5">
            <Button
              size="sm"
              variant="primary"
              icon={Check}
              loading={pending}
              disabled={empty || busy}
              title={empty ? '본문이 없어 승인할 수 없습니다' : '승인 후 예약·시간·하루 상한·간격 조건에 맞을 때 게시합니다'}
              onClick={() => run(() => approveAction(post.id, post.content_revision))}
            >
              승인
            </Button>
            <Button
              size="sm"
              icon={Send}
              loading={pending}
              disabled={empty || !canPublish || busy}
              title={canPublish ? '지금 바로 게시합니다' : '토큰을 먼저 등록하세요'}
              onClick={() => run(() => publishNowAction(post.id, post.content_revision))}
            >
              바로 게시
            </Button>
            <Button size="sm" icon={Pencil} disabled={busy} onClick={() => setEditing(true)}>
              수정
            </Button>
            <Button
              size="sm"
              icon={RefreshCw}
              loading={regenerating}
              disabled={busy || editing || rejecting || !canRegenerate}
              title={
                isReply
                  ? '같은 댓글에 답글 초안을 새로 만듭니다 (30~60초). 지금 초안은 취소됩니다'
                  : empty
                    ? 'AI로 본문을 생성합니다 (30~60초)'
                    : '같은 미디어로 본문만 다시 씁니다 (30~60초)'
              }
              onClick={() =>
                startRegenerate(() =>
                  report(() => isReply
                    ? regenerateReplyAction(post.id, post.content_revision)
                    : regenerateAction(post.id, {
                      voice: nextVoice === '' ? undefined : (nextVoice as VoiceKey),
                      expectedRevision: post.content_revision,
                    })),
                )
              }
              className="tnum"
            >
              {regenerating ? `생성 중… ${regenSec}초` : empty ? 'AI 생성' : '다시 생성'}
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
            <Button
              size="sm"
              variant="ghost"
              icon={Ban}
              loading={pending}
              disabled={busy}
              title={isReply ? '이 댓글에는 답글을 달지 않습니다 (응답 거절). 사유를 적으면 다음 답글 초안에 반영됩니다 (선택)' : '사유를 적으면 다음 글을 쓸 때 반영됩니다 (선택)'}
              onClick={() => setRejecting((v) => !v)}
            >
              거절
            </Button>
          </div>

          {rejecting ? (
            // 사유를 적을 자리. 비워도 거절된다 — 사유는 "왜 이 글이 아닌지" 를 모델에게
            // 알려 주는 용도라, 이 사람이 회사에 안 다닌다는 식의 사실을 적으면 다음 글부터 반영된다.
            <form
              className="mt-2 flex flex-wrap items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                run(() => rejectAction(post.id, reason, post.content_revision))
              }}
            >
              <Input
                aria-label="거절 사유 (선택)"
                autoFocus
                value={reason}
                disabled={busy}
                maxLength={300}
                onChange={(e) => setReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRejecting(false)
                }}
                placeholder={isReply ? '왜 거절하는지 (선택) — 예: 너무 길고 설명조라서' : '왜 거절하는지 (선택) — 예: 퇴사했는데 회사 이야기라서'}
                className="min-w-0 flex-1 basis-60"
              />
              <Button type="submit" size="sm" variant="destructive" icon={Ban} loading={pending} disabled={busy}>
                {reason.trim() ? '사유와 함께 거절' : '거절'}
              </Button>
              <Button size="sm" variant="ghost" type="button" icon={X} onClick={() => setRejecting(false)}>
                취소
              </Button>
            </form>
          ) : null}

          {rejecting && isReply ? (
            <p className="mt-1 text-xs text-muted-foreground">
              거절하면 이 댓글은 &apos;응답 거절&apos;로 옮겨 답글을 달지 않습니다. 하트는 그대로 누를 수 있습니다. 초안만 바꾸려면 &apos;다시 생성&apos;이나 &apos;수정&apos;을 쓰세요.
            </p>
          ) : null}

          {regenerating ? (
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
