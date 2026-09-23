'use client'

import { useActionState, useState, useTransition } from 'react'
import Link from 'next/link'
import {
  ArrowUpRight,
  Ban,
  Eye,
  EyeOff,
  RotateCcw,
  ShieldCheck,
  ShieldX,
  Sparkles,
} from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Textarea } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { REPLY_STATUS_LABEL, TEXT_LIMIT } from '@/lib/status'
import { draftNow, ignore, reset, setSpam, toggleHide, writeReplyAction, type ActionResult } from './actions'

/**
 * 받은 답글 한 건.
 *
 * 화면 설계 두 가지
 * 1. **원글을 함께 보여 준다.** 답글만 보면 "이게 무슨 말에 대한 답인지" 를 알 수 없어
 *    사람이 초안의 적절성을 판단할 수 없다.
 * 2. **스팸 판정 근거를 항상 보여 준다.** 판정은 틀릴 수 있고, 틀렸을 때 되돌리는 버튼이
 *    바로 옆에 있어야 한다 (`is_spam=1` 은 자동 초안 대상에서 영구히 제외되는 상태다).
 */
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
    notify({ ...result, href: result.postId ? `/queue?post=${result.postId}#post-${result.postId}` : `/replies?reply=${props.id}#reply-${props.id}` })
    if (result.ok) setWriting(false)
    return result
  }, null)

  async function report(fn: () => Promise<ActionResult>) {
    let result: ActionResult
    try { result = await fn() }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    setResult(result)
    notify({ ...result, ...(result.postId ? { href: `/queue?post=${result.postId}#post-${result.postId}` } : {}) })
  }

  function run(fn: () => Promise<ActionResult>) {
    if (pending || drafting || saving || writing) return
    startTransition(() => report(fn))
  }

  const { id, status, isSpam, hidden } = props
  const responded = status === 'responded'
  const draftPublished = props.draftStatus === 'published'
  const canWrite = !props.own && !responded && status !== 'ignored' && !isSpam && !hidden
  const canDraft = canWrite && !props.draftText && Boolean(props.text?.trim())
  const busy = pending || drafting || saving

  return (
    <Card as="article">
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs">
          {props.author ? `@${props.author}` : '비공개 사용자'}
        </span>
        <Badge tone={responded ? 'success' : status === 'ignored' ? 'neutral' : 'info'}>
          {REPLY_STATUS_LABEL[status] ?? status}
        </Badge>
        {isSpam ? <Badge tone="warn">스팸 의심</Badge> : null}
        {hidden ? <Badge tone="danger">숨김</Badge> : null}
        <span className="ml-auto text-xs text-muted-foreground">{props.timeLabel}</span>
      </div>

      {props.rootText ? (
        <p className="mb-1.5 whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-xs text-muted-foreground">
          내 글: {props.rootText}
        </p>
      ) : null}
      <div className="mb-2 flex flex-wrap gap-2 text-xs">
        <Link href={`/replies?reply=${id}#reply-${id}`} className="text-primary underline">댓글 #{id}</Link>
        {props.rootPostId ? <Link href={`/posts?post=${props.rootPostId}#post-${props.rootPostId}`} className="text-primary underline">원글 기록</Link> : null}
        {props.draftPostId ? <Link href={`${['pending', 'draft'].includes(props.draftStatus ?? '') ? '/queue' : '/posts'}?post=${props.draftPostId}#post-${props.draftPostId}`} className="text-primary underline">{draftPublished ? '보낸 답글 기록' : '답글 초안 확인'}</Link> : null}
      </div>

      <p className="text-[15px] whitespace-pre-wrap">{props.text ?? '(내용 없음)'}</p>

      {isSpam && props.spamReason ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          스팸 판단 근거: {props.spamReason}
          {props.spamScore !== null ? (
            <span className="tnum font-mono"> (확신도 {props.spamScore.toFixed(2)})</span>
          ) : null}
        </p>
      ) : null}

      {props.draftText ? (
        <div className="mt-2 rounded-[var(--radius-md)] bg-muted p-2">
          <p className="mb-1 text-xs font-semibold text-muted-foreground">
            {draftPublished ? '보낸 답글' : props.draftStatus === 'rejected' ? '취소된 답글 초안' : '내 답글 초안'}{props.draftStatusLabel ? ` · ${props.draftStatusLabel}` : ''}
          </p>
          {responded && !draftPublished ? <p className="mb-1 text-xs text-muted-foreground">이미 답변한 댓글입니다. 아래 초안이 게시 완료됐다는 의미는 아닙니다.</p> : null}
          <p className="text-[15px] whitespace-pre-wrap">{props.draftText}</p>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-1.5">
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
        {canWrite ? <Button size="sm" disabled={busy || writing} onClick={() => { setSource(props); setText(props.draftText ?? ''); setWriting(true) }}>직접 답글 작성</Button> : null}

        {props.permalink ? (
          <a
            href={props.permalink}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-2 text-xs font-semibold transition-colors duration-[180ms] hover:bg-muted md:min-h-[32px]"
          >
            <ArrowUpRight size={14} aria-hidden />
            원문
          </a>
        ) : null}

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

        {responded ? null : status === 'ignored' || status === 'drafted' ? (
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            loading={pending}
            disabled={busy || writing}
            title="기존 미게시 초안을 취소하고 다시 확인합니다. 숨김·스팸 상태는 별도로 해제해야 합니다."
            onClick={() => run(() => reset(id))}
          >
            {props.draftText ? '초안 취소·다시 확인' : '미확인으로 표시'}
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
    </Card>
  )
}
