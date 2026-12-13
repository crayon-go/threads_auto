'use client'

import { useActionState, useState, useTransition } from 'react'
import Link from 'next/link'
import {
  ArrowUpRight,
  Ban,
  CornerDownRight,
  OctagonAlert,
  RotateCcw,
  Send,
  UserPlus,
  Sparkles,
} from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button, SubmitButton, buttonClass } from '@/components/button'
import { Field, Textarea } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { REPLY_STATUS_LABEL, TEXT_LIMIT, queueHref, recordHref } from '@/lib/status'
import { cancelPublishAction, publishNowAction } from '../posts/actions'
import { PublishCountdown } from '@/components/publish-countdown'
import type { PublishEta } from '@/lib/services/background-work'
import { isBlankComment } from '@/lib/comment-media'
import { isFollowGreeting, threadsProfileUrl } from '@/lib/comment-tags'
import { CommentMedia } from './comment-media'
import { ThreadFlag } from './thread-flag'
import { levelName, threadClass } from './thread-level'
import { draftNow, ignore, reset, writeReplyAction, type ActionResult } from './actions'

/**
 * 받은 답글 한 건.
 *
 * 화면 설계 두 가지
 * 1. **원글을 함께 보여 준다.** 답글만 보면 "이게 무슨 말에 대한 답인지" 를 알 수 없어
 *    사람이 초안의 적절성을 판단할 수 없다.
 * 2. **스팸 판정 근거를 항상 보여 준다.** 판정은 틀릴 수 있고, 틀렸을 때 되돌리는 버튼이
 *    바로 옆에 있어야 한다 (`is_spam=1` 은 초안 대상에서 영구히 제외되는 상태다).
 * 3. **대댓글은 카드 안에 들여 쓴다.** 우리 답글 밑에 상대가 또 단 말에는 답하지 않는다.
 *    그래도 무슨 말을 했는지는 같은 자리에서 보여야 한다.
 *
 * 하트는 다루지 않는다 (API 에 기능이 없다). 대신 모든 댓글에 'Threads에서 열기' 를 둬서 바로 가서 누를 수 있게 한다.
 */
export type FollowUpProps = {
  id: number
  status?: string
  author: string | null
  text: string | null
  /** 'me' 면 우리 답글에 단 말, 그 외는 상대 아이디 */
  replyTo: string | null
  timeLabel: string
  openHref: string | null
  cautionReason: string | null
  isSpam: boolean
  hidden: boolean
  /** 2 대댓글, 3 대대댓글 … */
  depth: number
  /** 이 사람이 지금까지 내 글에 단 댓글 수 */
  authorComments?: number | null
  /** 댓글에 단 사진·영상 (API 의 media_type 과 미리보기 주소) */
  mediaType?: string | null
  mediaUrl?: string | null
}

export type ReplyCardProps = {
  id: number
  author: string | null
  text: string | null
  permalink: string | null
  status: string
  isSpam: boolean
  spamScore: number | null
  spamReason: string | null
  hidden: boolean
  /** 서버에서 KST 로 포맷한 문구 */
  timeLabel: string
  rootText: string | null
  draftText: string | null
  draftStatusLabel: string | null
  draftStatus: string | null
  draftPostId: number | null
  draftRevision: number | null
  /** 게시한 내 답글의 Threads 주소 */
  draftPermalink?: string | null
  rootPostId: number | null
  own: boolean
  claudeReady: boolean
  canCallApi: boolean
  /** 'follow_up' 에는 답글을 달지 않는다 */
  /** answer — 내 되물음에 답한 대댓글. 댓글처럼 한 번 더 답한다 */
  level?: 'comment' | 'follow_up' | 'answer'
  replyTo?: string | null
  cautionReason?: string | null
  /** 답글 승인 큐에서 초안을 거절한 댓글 — 답글은 달지 않는다 */
  declined?: boolean
  declineReason?: string | null
  /** 앱이 스스로 답하지 않기로 한 이유 (AI 판단·댓글 수정). 사람이 고른 응답 안 함에는 없다 */
  skipReason?: string | null
  /** 이어쓰기에 달린 댓글이면 그 이어쓰기 본문 */
  selfThreadText?: string | null
  /** Threads 에서 직접 단 우리 답글 */
  ownedAnswerText?: string | null
  mediaType?: string | null
  mediaUrl?: string | null
  /** 초안 대기열 — 0 이면 만드는 중, n 이면 n번째로 기다리는 중 */
  draftQueuePosition?: number | null
  /** 마지막 초안 요청의 결과 (실패·생략 이유, 검토 사유) */
  draftNote?: string | null
  /** 게시 대기열 — 언제 올라갈지 (없으면 대기열에 없다) */
  publishEta?: PublishEta | null
  publishError?: string | null
  /** 이 사람이 지금까지 내 글에 단 댓글 수 (대댓글 포함) */
  authorComments?: number | null
  /** 'Threads에서 열기' 로 갈 곳 — 댓글 링크가 없으면(비공개 계정) 원글 */
  openHref?: string | null
  followUps?: FollowUpProps[]
}

function replyToLabel(replyTo: string | null | undefined, depth = 2): string {
  const name = levelName(depth)
  if (!replyTo) return name
  return replyTo === 'me' ? `내 답글에 단 ${name}` : `@${replyTo} 에게 단 ${name}`
}

/** 주의·본문 없음은 단계 색 대신 따로 칠한다. 둘 다면 주의가 앞선다. */
function cardClass(depth: number, caution: string | null | undefined, blank: boolean): string {
  return caution ? 'thread-caution' : blank ? 'thread-blank' : threadClass(depth)
}

/** 이 사람이 내 글에 몇 번 댓글을 달았는지. 처음이면 '첫 댓글', 단골이면 횟수를 보여 준다. */
function AuthorCount({ count }: { count: number | null | undefined }) {
  if (!count) return null
  const title = '지금까지 내 글에 단 댓글 수 (대댓글 포함, 앱이 모은 댓글 기준)'
  return count === 1
    ? <span title={title}><Badge tone="info">첫 댓글</Badge></span>
    : <span className="text-xs text-muted-foreground" title={title}>내 글에 댓글 {count}번</span>
}

/** 내가 쓴 글(답글·이어쓰기)은 단계와 상관없이 같은 색으로 보인다. */
function MineBlock({ label, children }: { label: string; children: string }) {
  return (
    <div className="thread-mine mt-2 rounded-[var(--radius-md)] p-2">
      <p className="mb-1 text-xs font-semibold text-[var(--thread-mine)]">{label}</p>
      <p className="text-[15px] whitespace-pre-wrap break-words">{children}</p>
    </div>
  )
}

/**
 * 맞팔 인사 댓글이면 그 사람 프로필을 연다. 팔로우·하트는 API 에 없어 거기서 직접 하고, 리포스트는 골라서 한다.
 * 맞팔인지도 API 로 알 수 없어 열린 화면의 팔로우 버튼으로 확인한다.
 */
function ProfileLink({ author }: { author: string | null }) {
  const href = threadsProfileUrl(author)
  if (!href) return null
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" title="Threads에서 이 사람 프로필을 엽니다. 팔로우와 하트는 거기서 직접 하고, 리포스트는 골라서 하세요"
      className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-2 text-xs font-semibold transition-colors duration-[180ms] hover:bg-muted md:min-h-[32px]">
      <UserPlus size={14} aria-hidden />
      프로필 가기
    </a>
  )
}

function OpenLink({ href }: { href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-2 text-xs font-semibold transition-colors duration-[180ms] hover:bg-muted md:min-h-[32px]"
    >
      <ArrowUpRight size={14} aria-hidden />
      Threads에서 열기
    </a>
  )
}

/**
 * 게시한 뒤에도 '승인하고 게시' 자리에 남는다 — 버튼이 사라지면 게시됐는지 한눈에 안 보인다.
 * 누르면 Threads 에서 내가 단 답글을 연다. 주소를 아직 못 받았으면 댓글을 연다 (답글이 그 밑에 있다).
 */
function PublishedLink({ href }: { href: string | null }) {
  const label = <><Send size={14} aria-hidden />게시됨</>
  if (!href) return <Button size="sm" disabled className="!text-[var(--status-published)]">{label}</Button>
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" title="Threads에서 내가 단 답글을 엽니다"
      className={`${buttonClass('secondary', 'sm')} !text-[var(--status-published)]`}>
      {label}
      <ArrowUpRight size={12} aria-hidden />
    </a>
  )
}

function CautionNote({ reason }: { reason: string }) {
  return (
    <p className="mt-1.5 flex items-start gap-1 text-xs text-[var(--c-destructive)]">
      <OctagonAlert size={14} className="mt-[3px] shrink-0" aria-hidden />
      <span>주의: {reason} — 답글을 달지 않고 표시만 합니다.</span>
    </p>
  )
}

/** 글과 사진을 보여 준다. 둘 다 없으면 빈 줄 대신 이유를 보여 준다. */
function CommentBody({ text, mediaType, mediaUrl, href }: { text: string | null; mediaType?: string | null; mediaUrl?: string | null; href: string | null }) {
  if (isBlankComment({ text, media_type: mediaType })) {
    return (
      <p className="text-xs text-muted-foreground">
        Threads API 가 글도 사진도 주지 않았습니다. 스티커만 단 댓글이거나 봇일 수 있어 답글을 달지 않습니다. 사람이 단 댓글이면 Threads에서 직접 챙기세요.
      </p>
    )
  }
  return (
    <>
      {text?.trim() ? <p className="text-[15px] whitespace-pre-wrap">{text}</p> : null}
      <CommentMedia mediaType={mediaType} mediaUrl={mediaUrl} href={href} />
    </>
  )
}

/** 우리 답글 밑에 달린 말. 답하지 않는다. */
function FollowUp(props: FollowUpProps & { report: (fn: () => Promise<ActionResult>) => void; busy: boolean }) {
  return (
    <li id={`reply-${props.id}`} className={`${cardClass(props.depth, props.cautionReason, isBlankComment({ text: props.text, media_type: props.mediaType }))} rounded-[var(--radius-md)] p-2.5 ${props.depth >= 4 ? 'ml-4 md:ml-8' : props.depth === 3 ? 'ml-2 md:ml-4' : ''}`}>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <CornerDownRight size={14} className="text-[var(--thread-color)]" aria-hidden />
        <span className="font-mono text-xs">{props.author ? `@${props.author}` : '비공개 사용자'}</span>
        <AuthorCount count={props.authorComments} />
        <span className="text-xs font-semibold text-[var(--thread-color)]">{replyToLabel(props.replyTo, props.depth)}</span>
        {props.cautionReason ? <ThreadFlag kind="caution">주의 · {props.cautionReason}</ThreadFlag> : null}
        {isBlankComment({ text: props.text, media_type: props.mediaType }) ? <ThreadFlag kind="blank" /> : null}
        {isFollowGreeting(props.text) ? <Badge tone="info">맞팔 인사</Badge> : null}
        {props.isSpam ? <Badge tone="warn">스팸 의심</Badge> : null}
        {props.hidden ? <Badge tone="danger">숨김</Badge> : null}
        <span className="ml-auto text-xs text-muted-foreground">{props.timeLabel}</span>
      </div>
      <CommentBody text={props.text} mediaType={props.mediaType} mediaUrl={props.mediaUrl} href={props.openHref} />
      {props.cautionReason ? <CautionNote reason={props.cautionReason} /> : null}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {props.openHref ? <OpenLink href={props.openHref} /> : null}
        {isFollowGreeting(props.text) ? <ProfileLink author={props.author} /> : null}
        <Button size="sm" icon={props.status === 'ignored' && !props.cautionReason && !props.isSpam && !props.hidden ? RotateCcw : Ban} disabled={props.busy}
          title={props.status === 'ignored' && !props.cautionReason ? '응답 안 함 표시를 취소하고 대댓글 분류로 되돌립니다. 답글은 자동 생성하지 않습니다.' : '확인만 하고 답하지 않도록 정리합니다. Threads의 댓글은 삭제하거나 숨기지 않습니다.'}
          onClick={() => props.report(() => props.status === 'ignored' && !props.cautionReason && !props.isSpam && !props.hidden ? reset(props.id) : ignore(props.id))}>
          {props.status === 'ignored' && !props.cautionReason && !props.isSpam && !props.hidden ? '생성 대기로' : '응답 안 함'}
        </Button>
        {props.cautionReason || props.isSpam || props.hidden ? <Button size="sm" variant="ghost" icon={RotateCcw} disabled={props.busy}
          title="주의·스팸 표시를 해제합니다. 실제로 숨겨진 댓글은 Threads 숨김도 해제합니다."
          onClick={() => props.report(() => reset(props.id))}>
          생성 대기로
        </Button> : null}
      </div>
    </li>
  )
}

export function ReplyCard(props: ReplyCardProps) {
  const { notify } = useActionNotice()
  const [pending, startTransition] = useTransition()
  // 초안 요청 — 대기열에 넣고 바로 끝난다. 실제 생성(30~60초)은 서버가 뒤에서 하고 draftQueuePosition 으로 보인다
  const [drafting, startDraft] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)
  const [writing, setWriting] = useState(false)
  const [source, setSource] = useState(props)
  const [text, setText] = useState(props.draftText ?? '')
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    let result: ActionResult
    try { result = await writeReplyAction(prev, data) }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    notify({ ...result, href: result.postId ? queueHref({ id: result.postId, type: 'reply' }) : `/replies?reply=${props.id}#reply-${props.id}` })
    if (result.ok) setWriting(false)
    return result
  }, null)

  async function report(fn: () => Promise<ActionResult>) {
    let result: ActionResult
    try { result = await fn() }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    setResult(result)
    notify({ ...result, ...(result.postId ? { href: queueHref({ id: result.postId, type: 'reply' }) } : {}) })
  }

  function run(fn: () => Promise<ActionResult>) {
    if (pending || drafting || saving || writing) return
    startTransition(() => report(fn))
  }

  const { id, status, isSpam, hidden } = props
  const followUp = props.level === 'follow_up'
  const caution = props.cautionReason ?? null
  const responded = status === 'responded'
  const draftPublished = props.draftStatus === 'published'
  const blank = isBlankComment({ text: props.text, media_type: props.mediaType })
  const greeting = isFollowGreeting(props.text)
  const skipped = status === 'ignored' && Boolean(props.skipReason)
  const canWrite = !props.own && !followUp && !caution && !blank && !responded && status !== 'ignored' && !isSpam && !hidden
  const canDraft = canWrite && !props.draftText
  // 승인과 게시를 한 번에. 초안 내용을 고치려면 '답글 고치기' 로 다시 저장한다.
  const canSend = canWrite && Boolean(props.draftText?.trim()) && props.draftPostId !== null &&
    props.draftRevision !== null && ['pending', 'approved'].includes(props.draftStatus ?? '')
  const busy = pending || drafting || saving
  // 서버가 뒤에서 처리 중이다. 이 카드만 기다리고 다른 카드는 그대로 쓴다
  const draftQueued = props.draftQueuePosition !== null && props.draftQueuePosition !== undefined
  const publishEta: PublishEta | null = props.publishEta ?? (props.draftStatus === 'publishing' ? { at: null, exact: false, started: true, ahead: 0 } : null)
  const publishQueued = publishEta !== null
  const queued = draftQueued || publishQueued
  const openHref = props.openHref ?? props.permalink

  return (
    <Card as="article" className={cardClass(followUp ? 2 : 1, caution, blank)}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-[var(--thread-color)]">{followUp ? '대댓글' : '댓글'}</span>
        <span className="font-mono text-xs">
          {props.author ? `@${props.author}` : '비공개 사용자'}
        </span>
        <AuthorCount count={props.authorComments} />
        <Badge tone={responded ? 'success' : status === 'ignored' ? 'neutral' : 'info'}>
          {status === 'ignored' && skipped ? 'AI 생략' : REPLY_STATUS_LABEL[status] ?? status}
        </Badge>
        {followUp ? <Badge>{replyToLabel(props.replyTo)}</Badge> : null}
        {caution ? <ThreadFlag kind="caution">주의 · {caution}</ThreadFlag> : null}
        {blank ? <ThreadFlag kind="blank" /> : null}
        {greeting ? <Badge tone="info">맞팔 인사</Badge> : null}
        {isSpam ? <Badge tone="warn">스팸 의심</Badge> : null}
        {hidden ? <Badge tone="danger">숨김</Badge> : null}
        <span className="ml-auto text-xs text-muted-foreground">{props.timeLabel}</span>
      </div>

      {props.rootText ? (
        <p className="mb-1.5 whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-xs text-muted-foreground">
          내 글: {props.rootText}
        </p>
      ) : null}
      {props.selfThreadText ? (
        <p className="thread-mine mb-1.5 line-clamp-3 whitespace-pre-wrap break-words rounded-[var(--radius-sm)] py-1 pl-2 text-xs text-muted-foreground">
          <span className="font-semibold text-[var(--thread-mine)]">내 이어쓰기에 단 댓글</span> · {props.selfThreadText}
        </p>
      ) : null}
      <div className="mb-2 flex flex-wrap gap-2 text-xs">
        <Link href={`/replies?reply=${id}#reply-${id}`} className="text-primary underline">댓글 #{id}</Link>
        {props.draftPostId ? <Link href={['pending', 'draft'].includes(props.draftStatus ?? '') ? queueHref({ id: props.draftPostId, type: 'reply' }) : recordHref({ id: props.draftPostId, type: 'reply' })} className="text-primary underline">{draftPublished ? '보낸 답글 기록' : '답글 초안 확인'}</Link> : null}
      </div>

      <CommentBody text={props.text} mediaType={props.mediaType} mediaUrl={props.mediaUrl} href={openHref} />
      {caution ? <CautionNote reason={caution} /> : null}
      {props.declined ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          답글 초안을 거절해 이 댓글에는 답글을 달지 않습니다.{props.declineReason ? ` 사유: ${props.declineReason}` : ''}
        </p>
      ) : skipped ? (
        <p className="mt-1.5 text-xs text-muted-foreground">AI 생략 이유: {props.skipReason}</p>
      ) : null}

      {isSpam && props.spamReason ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          스팸 판단 근거: {props.spamReason}
          {props.spamScore !== null ? (
            <span className="tnum font-mono"> (확신도 {props.spamScore.toFixed(2)})</span>
          ) : null}
        </p>
      ) : null}

      {props.draftText ? (
        <div className={`${props.draftStatus === 'rejected' ? 'bg-muted' : 'thread-mine'} mt-2 rounded-[var(--radius-md)] p-2`}>
          <p className={`mb-1 text-xs font-semibold ${props.draftStatus === 'rejected' ? 'text-muted-foreground' : 'text-[var(--thread-mine)]'}`}>
            {draftPublished ? '내가 단 답글' : props.draftStatus === 'rejected' ? (props.declined ? '거절한 답글 초안' : '취소된 답글 초안') : '내 답글 초안'}{props.draftStatusLabel ? ` · ${props.draftStatusLabel}` : ''}
          </p>
          {responded && !draftPublished ? <p className="mb-1 text-xs text-muted-foreground">이미 답변한 댓글입니다. 아래 초안이 게시 완료됐다는 의미는 아닙니다.</p> : null}
          <p className="text-[15px] whitespace-pre-wrap">{props.draftText}</p>
        </div>
      ) : props.ownedAnswerText ? (
        <MineBlock label="내가 Threads에서 직접 단 답글">{props.ownedAnswerText}</MineBlock>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-1.5">
        {draftPublished ? <PublishedLink href={props.draftPermalink ?? openHref} /> : null}
        {publishEta ? (
          // 대기 중에도 다른 버튼과 상관없이 취소할 수 있어야 한다 — run() 의 busy 검사를 거치지 않는다
          <PublishCountdown eta={publishEta} busy={pending} onCancel={() => startTransition(() => report(() => cancelPublishAction(props.draftPostId!)))} />
        ) : canSend ? (
          <Button
            size="sm"
            variant="primary"
            icon={Send}
            loading={pending}
            disabled={!props.canCallApi || busy || writing}
            title={props.canCallApi ? '위 답글을 승인하고 바로 Threads에 올립니다' : '토큰을 먼저 등록하세요'}
            onClick={() => run(() => publishNowAction(props.draftPostId!, props.draftRevision!))}
          >
            승인하고 게시
          </Button>
        ) : null}
        {draftQueued ? (
          <Button size="sm" variant="primary" icon={Sparkles} loading disabled title="서버가 뒤에서 만듭니다. 다 되면 카드에 나타납니다">
            {props.draftQueuePosition === 0 ? '초안 만드는 중…' : `초안 대기 ${props.draftQueuePosition}번째`}
          </Button>
        ) : canDraft ? (
          <Button
            size="sm"
            variant="primary"
            icon={Sparkles}
            loading={drafting}
            disabled={!props.claudeReady || busy || writing}
            title={
              props.claudeReady
                ? '대화에 맞는 답글을 만들고, 불필요한 응답은 생략합니다'
                : 'Claude 키가 설정되지 않았습니다'
            }
            onClick={() => startDraft(() => report(() => draftNow(id)))}
          >
            답글 초안
          </Button>
        ) : null}
        {canWrite ? <Button size="sm" disabled={busy || writing || queued} title={queued ? '초안을 만들거나 올리는 중에는 고칠 수 없습니다' : undefined} onClick={() => { setSource(props); setText(props.draftText ?? ''); setWriting(true) }}>{canSend ? '답글 고치기' : '직접 답글 작성'}</Button> : null}

        {openHref ? <OpenLink href={openHref} /> : null}
        {greeting ? <ProfileLink author={props.author} /> : null}

        {props.own || !(caution || isSpam || hidden) ? null : (
          <Button
            size="sm"
            variant="ghost"
            icon={OctagonAlert}
            loading={pending}
            disabled={busy || writing}
            title="주의·스팸 표시를 해제하고 생성 대기로 되돌립니다. 실제로 숨겨진 댓글은 Threads 숨김도 해제합니다."
            onClick={() => run(() => reset(id))}
          >
            생성 대기로
          </Button>
        )}

        {responded || props.own ? null : status === 'ignored' && !caution && !isSpam && !hidden ? (
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            loading={pending}
            disabled={busy || writing}
            title={props.declined
              ? '응답 거절을 풀고 생성 대기로 되돌립니다. 거절한 초안은 다시 쓰지 않습니다'
              : '기존 미게시 초안을 취소하고 다시 확인합니다. 숨김·스팸 상태는 별도로 해제해야 합니다.'}
            onClick={() => run(() => reset(id))}
          >
            생성 대기로
          </Button>
        ) : (
          <Button
            size="sm"
            icon={Ban}
            loading={pending}
            disabled={busy || writing}
            title="이 댓글에는 답하지 않습니다. 미게시 답글 초안·예약을 취소하고 응답 안 함으로 옮깁니다. Threads의 댓글은 삭제하거나 숨기지 않습니다."
            onClick={() => run(() => ignore(id))}
          >
            응답 안 함
          </Button>
        )}
        {!responded && !caution && !blank && !props.own && !followUp && status === 'drafted' ? (
          <Button size="sm" variant="ghost" icon={RotateCcw} loading={pending} disabled={busy || writing}
            title="기존 미게시 초안을 취소하고 생성 대기로 되돌립니다."
            onClick={() => run(() => reset(id))}>
            초안 취소·다시 확인
          </Button>
        ) : null}
      </div>
      {writing ? (
        <form action={action} className="mt-3 flex flex-col gap-2">
          <input type="hidden" name="reply_id" value={id} />
          <input type="hidden" name="reply_text" value={source.text ?? ''} />
          <input type="hidden" name="draft_id" value={source.draftPostId ?? ''} />
          <input type="hidden" name="revision" value={source.draftRevision ?? ''} />
          <Field label="직접 쓸 답글" htmlFor={`reply-text-${id}`} hint={`${[...text].length} / ${TEXT_LIMIT}자 · 전송하지 않고 승인 대기로 저장합니다.`}>
            <Textarea id={`reply-text-${id}`} name="text" rows={3} value={text} readOnly={saving || !canWrite} onChange={(e) => setText(e.target.value)} />
          </Field>
          {state && !state.ok ? <Alert tone="danger">{state.message}</Alert> : null}
          <div className="flex gap-1.5">
            <SubmitButton size="sm" disabled={busy || !canWrite || !text.trim() || [...text].length > TEXT_LIMIT}>승인 대기로 저장</SubmitButton>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setWriting(false)}>취소</Button>
          </div>
        </form>
      ) : null}

      {props.draftQueuePosition === 0 ? (
        <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
          대화 맥락을 확인하고 있습니다. 답변·감사·공감·대화 종료 또는 응답 생략을 선택합니다.
        </p>
      ) : null}
      {!queued && props.draftNote && !(skipped && props.draftNote === props.skipReason) ?<p className="mt-2 text-xs text-muted-foreground">마지막 초안 요청: {props.draftNote}</p> : null}
      {!queued && props.publishError ? (
        <div className="mt-2"><Alert tone="warn" title="게시하지 못했습니다">{props.publishError}</Alert></div>
      ) : null}

      {result && !result.ok ? (
        <div className="mt-2">
          <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
        </div>
      ) : null}

      {props.followUps?.length ? (
        <ul className="mt-3 flex flex-col gap-2" aria-label="대댓글">
          {props.followUps.map((f) => (
            <FollowUp key={f.id} {...f} busy={busy || writing} report={run} />
          ))}
        </ul>
      ) : null}
    </Card>
  )
}
