'use client'

import { useActionState, useState, useTransition } from 'react'
import Link from 'next/link'
import {
  ArrowUpRight,
  Ban,
  CornerDownRight,
  Eye,
  EyeOff,
  Heart,
  OctagonAlert,
  RotateCcw,
  Send,
  ShieldCheck,
  ShieldX,
  Sparkles,
} from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button, SubmitButton, buttonClass } from '@/components/button'
import { Field, Textarea } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { REPLY_STATUS_LABEL, TEXT_LIMIT, queueHref } from '@/lib/status'
import { publishNowAction } from '../posts/actions'
import { ThreadFlag } from './thread-flag'
import { levelName, threadClass } from './thread-level'
import { draftNow, ignore, reset, setCautionAction, setLikedAction, setSpam, toggleHide, writeReplyAction, type ActionResult } from './actions'

/**
 * 받은 답글 한 건.
 *
 * 화면 설계 두 가지
 * 1. **원글을 함께 보여 준다.** 답글만 보면 "이게 무슨 말에 대한 답인지" 를 알 수 없어
 *    사람이 초안의 적절성을 판단할 수 없다.
 * 2. **스팸 판정 근거를 항상 보여 준다.** 판정은 틀릴 수 있고, 틀렸을 때 되돌리는 버튼이
 *    바로 옆에 있어야 한다 (`is_spam=1` 은 초안 대상에서 영구히 제외되는 상태다).
 * 3. **대댓글은 카드 안에 들여 쓴다.** 우리 답글 밑에 상대가 또 단 말은 답하지 않고 하트만
 *    누른다. 그래도 무슨 말을 했는지는 같은 자리에서 보여야 한다.
 *
 * 하트는 Threads API 에 누르는 기능도, 눌렀는지 알려 주는 필드도 없다. 그래서 '하트 누르러 가기' 한 번으로
 * 그 댓글을 새 탭에 열고 바로 눌렀다고 기록한다 — 돌아와서 다시 누르지 않게. 실수로 열었으면 '하트 눌렀음'
 * 을 눌러 기록을 지운다. 주의(만남·연락처·신상 질문) 댓글에는 하트 버튼을 두지 않는다.
 */
export type FollowUpProps = {
  id: number
  author: string | null
  text: string | null
  /** 'me' 면 우리 답글에 단 말, 그 외는 상대 아이디 */
  replyTo: string | null
  timeLabel: string
  openHref: string | null
  liked: boolean
  likeEligible: boolean
  cautionReason: string | null
  isSpam: boolean
  hidden: boolean
  /** 2 대댓글, 3 대대댓글 … */
  depth: number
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
  rootPostId: number | null
  own: boolean
  claudeReady: boolean
  canCallApi: boolean
  /** 'follow_up' 은 하트만 누르고 답글은 달지 않는다 */
  level?: 'comment' | 'follow_up'
  replyTo?: string | null
  cautionReason?: string | null
  /** 답글 승인 큐에서 초안을 거절한 댓글 — 답글은 달지 않는다 */
  declined?: boolean
  declineReason?: string | null
  liked?: boolean
  likeEligible?: boolean
  /** 이어쓰기에 달린 댓글이면 그 이어쓰기 본문 */
  selfThreadText?: string | null
  /** Threads 에서 직접 단 우리 답글 */
  ownedAnswerText?: string | null
  /** 하트를 누르러 갈 곳 — 댓글 링크가 없으면(비공개 계정) 원글 */
  openHref?: string | null
  followUps?: FollowUpProps[]
}

function replyToLabel(replyTo: string | null | undefined, depth = 2): string {
  const name = levelName(depth)
  if (!replyTo) return name
  return replyTo === 'me' ? `내 답글에 단 ${name}` : `@${replyTo} 에게 단 ${name}`
}

/** 주의·본문 없음은 단계 색 대신 따로 칠한다. 둘 다면 주의가 앞선다. */
function cardClass(depth: number, caution: string | null | undefined, text: string | null): string {
  return caution ? 'thread-caution' : text?.trim() ? threadClass(depth) : 'thread-blank'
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

function LikeButton({ liked, busy, href, onToggle }: { liked: boolean; busy: boolean; href: string | null; onToggle: () => void }) {
  if (!liked && href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        aria-disabled={busy}
        title="Threads에서 이 댓글을 새 탭으로 열고 하트를 누른 것으로 기록합니다. 하트는 열린 화면에서 직접 누르세요 (API에는 좋아요 기능이 없습니다)"
        className={`${buttonClass('primary', 'sm')} ${busy ? 'pointer-events-none opacity-50' : ''}`}
        onClick={onToggle}
      >
        <Heart size={14} aria-hidden />
        하트 누르러 가기
      </a>
    )
  }
  return (
    <Button
      size="sm"
      variant={liked ? 'secondary' : 'primary'}
      icon={Heart}
      aria-pressed={liked}
      disabled={busy}
      title={liked ? '하트 기록을 지웁니다 (Threads의 하트는 그대로입니다)' : 'Threads에서 하트를 누른 뒤 표시하세요. API에는 좋아요 기능이 없습니다'}
      className={liked ? 'text-[var(--status-published)]' : ''}
      onClick={onToggle}
    >
      {liked ? '하트 눌렀음' : '하트 누름'}
    </Button>
  )
}

/** '하트 누르러 가기' 가 같은 곳을 열므로 그때는 'Threads에서 열기' 를 따로 두지 않는다. */
const opensForHeart = (eligible: boolean | undefined, liked: boolean | undefined, href: string | null) => Boolean(eligible && !liked && href)

function CautionNote({ reason }: { reason: string }) {
  return (
    <p className="mt-1.5 flex items-start gap-1 text-xs text-[var(--c-destructive)]">
      <OctagonAlert size={14} className="mt-[3px] shrink-0" aria-hidden />
      <span>주의: {reason} — 하트도 답글도 하지 않고 표시만 합니다.</span>
    </p>
  )
}

/** API 가 본문을 주지 않은 댓글은 빈 줄 대신 이유를 보여 준다. */
function CommentText({ text }: { text: string | null }) {
  if (text?.trim()) return <p className="text-[15px] whitespace-pre-wrap">{text}</p>
  return (
    <p className="text-xs text-muted-foreground">
      Threads API 가 본문을 주지 않았습니다. 사진·스티커만 단 댓글이거나 봇일 수 있어 하트도 답글도 하지 않습니다. 사람이 단 댓글이면 Threads에서 직접 챙기세요.
    </p>
  )
}

/** 우리 답글 밑에 달린 말. 답하지 않고 하트만 누른다. */
function FollowUp(props: FollowUpProps & { report: (fn: () => Promise<ActionResult>) => void; busy: boolean }) {
  return (
    <li id={`reply-${props.id}`} className={`${cardClass(props.depth, props.cautionReason, props.text)} rounded-[var(--radius-md)] p-2.5 ${props.depth >= 4 ? 'ml-4 md:ml-8' : props.depth === 3 ? 'ml-2 md:ml-4' : ''}`}>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <CornerDownRight size={14} className="text-[var(--thread-color)]" aria-hidden />
        <span className="font-mono text-xs">{props.author ? `@${props.author}` : '비공개 사용자'}</span>
        <span className="text-xs font-semibold text-[var(--thread-color)]">{replyToLabel(props.replyTo, props.depth)}</span>
        {props.cautionReason ? <ThreadFlag kind="caution">주의 · {props.cautionReason}</ThreadFlag> : null}
        {props.text?.trim() ? null : <ThreadFlag kind="blank" />}
        {props.isSpam ? <Badge tone="warn">스팸 의심</Badge> : null}
        {props.hidden ? <Badge tone="danger">숨김</Badge> : null}
        <span className="ml-auto text-xs text-muted-foreground">{props.timeLabel}</span>
      </div>
      <CommentText text={props.text} />
      {props.cautionReason ? <CautionNote reason={props.cautionReason} /> : null}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {props.likeEligible ? <LikeButton liked={props.liked} busy={props.busy} href={props.openHref} onToggle={() => props.report(() => setLikedAction(props.id, !props.liked))} /> : null}
        {props.openHref && !opensForHeart(props.likeEligible, props.liked, props.openHref) ? <OpenLink href={props.openHref} /> : null}
        <Button size="sm" variant="ghost" icon={OctagonAlert} disabled={props.busy}
          title={props.cautionReason ? '주의 표시를 해제합니다' : '만남·연락처·신상 질문이나 사진·정체 의심이면 표시합니다'}
          onClick={() => props.report(() => setCautionAction(props.id, !props.cautionReason))}>
          {props.cautionReason ? '주의 해제' : '주의 표시'}
        </Button>
      </div>
    </li>
  )
}

export function ReplyCard(props: ReplyCardProps) {
  const { notify } = useActionNotice()
  const [pending, startTransition] = useTransition()
  // 초안 생성은 30~60초 — 무시·숨기기와 로딩 표시를 공유하면 어느 게 도는지 알 수 없다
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
  const blank = !props.text?.trim()
  const canWrite = !props.own && !followUp && !caution && !blank && !responded && status !== 'ignored' && !isSpam && !hidden
  const canDraft = canWrite && !props.draftText
  // 승인과 게시를 한 번에. 초안 내용을 고치려면 '답글 고치기' 로 다시 저장한다.
  const canSend = canWrite && Boolean(props.draftText?.trim()) && props.draftPostId !== null &&
    props.draftRevision !== null && ['pending', 'approved'].includes(props.draftStatus ?? '')
  const busy = pending || drafting || saving
  const openHref = props.openHref ?? props.permalink

  return (
    <Card as="article" className={cardClass(followUp ? 2 : 1, caution, props.text)}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-[var(--thread-color)]">{followUp ? '대댓글' : '댓글'}</span>
        <span className="font-mono text-xs">
          {props.author ? `@${props.author}` : '비공개 사용자'}
        </span>
        <Badge tone={responded ? 'success' : status === 'ignored' ? 'neutral' : 'info'}>
          {props.declined ? '응답 거절' : REPLY_STATUS_LABEL[status] ?? status}
        </Badge>
        {followUp ? <Badge>{replyToLabel(props.replyTo)}</Badge> : null}
        {caution ? <ThreadFlag kind="caution">주의 · {caution}</ThreadFlag> : null}
        {blank ? <ThreadFlag kind="blank" /> : null}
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
        {props.rootPostId ? <Link href={`/posts?post=${props.rootPostId}#post-${props.rootPostId}`} className="text-primary underline">원글 기록</Link> : null}
        {props.draftPostId ? <Link href={['pending', 'draft'].includes(props.draftStatus ?? '') ? queueHref({ id: props.draftPostId, type: 'reply' }) : `/posts?post=${props.draftPostId}#post-${props.draftPostId}`} className="text-primary underline">{draftPublished ? '보낸 답글 기록' : '답글 초안 확인'}</Link> : null}
      </div>

      <CommentText text={props.text} />
      {caution ? <CautionNote reason={caution} /> : null}
      {props.declined ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          답글 초안을 거절해 이 댓글에는 답글을 달지 않습니다.{props.declineReason ? ` 사유: ${props.declineReason}` : ''}
        </p>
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
        {canSend ? (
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
        {props.likeEligible ? (
          <LikeButton liked={Boolean(props.liked)} busy={busy || writing} href={openHref} onToggle={() => run(() => setLikedAction(id, !props.liked))} />
        ) : null}
        {canDraft ? (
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
        {canWrite ? <Button size="sm" disabled={busy || writing} onClick={() => { setSource(props); setText(props.draftText ?? ''); setWriting(true) }}>{canSend ? '답글 고치기' : '직접 답글 작성'}</Button> : null}

        {openHref && !opensForHeart(props.likeEligible, props.liked, openHref) ? <OpenLink href={openHref} /> : null}

        {props.own ? null : (
          <Button
            size="sm"
            variant="ghost"
            icon={OctagonAlert}
            loading={pending}
            disabled={busy || writing}
            title={caution ? '주의 표시를 해제합니다. 응답 안 함이었다면 미확인으로 되돌립니다' : '만남·연락처·신상 질문이나 사진·정체 의심이면 표시합니다. 하트·답글 대상에서 빠집니다'}
            onClick={() => run(() => setCautionAction(id, !caution))}
          >
            {caution ? '주의 해제' : '주의 표시'}
          </Button>
        )}

        <Button
          size="sm"
          icon={isSpam ? ShieldCheck : ShieldX}
          loading={pending}
          disabled={busy || writing}
          title={
            isSpam
              ? '스팸 표시를 해제합니다. 취소된 답글은 자동 재개하지 않습니다'
              : '스팸으로 표시하고 아직 전송하지 않은 답글을 취소합니다'
          }
          onClick={() => run(() => setSpam(id, !isSpam))}
        >
          {isSpam ? '스팸 아님' : '스팸 표시'}
        </Button>

        <Button
          size="sm"
          icon={hidden ? Eye : EyeOff}
          loading={pending}
          disabled={!props.canCallApi || busy || writing}
          title={
            props.canCallApi
              ? hidden
                ? 'Threads 에서 숨김을 해제합니다'
                : 'Threads 에서 이 답글을 숨깁니다 (중첩 답글도 함께 숨겨집니다)'
              : '토큰을 먼저 등록하세요'
          }
          onClick={() => run(() => toggleHide(id, !hidden))}
        >
          {hidden ? '숨김 해제' : '숨기기'}
        </Button>

        {responded || followUp || caution || blank ? null : status === 'ignored' || status === 'drafted' ? (
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            loading={pending}
            disabled={busy || writing}
            title={props.declined
              ? '응답 거절을 풀고 답글 대기로 되돌립니다. 거절한 초안은 다시 쓰지 않습니다'
              : '기존 미게시 초안을 취소하고 다시 확인합니다. 숨김·스팸 상태는 별도로 해제해야 합니다.'}
            onClick={() => run(() => reset(id))}
          >
            {props.declined ? '거절 취소' : props.draftText ? '초안 취소·다시 확인' : '미확인으로 표시'}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            icon={Ban}
            loading={pending}
            disabled={busy || writing}
            onClick={() => run(() => ignore(id))}
          >
            무시
          </Button>
        )}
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

      {drafting ? (
        <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
          대화 맥락을 확인하고 있습니다. 답변·감사·공감·대화 종료 또는 응답 생략을 선택합니다.
        </p>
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
