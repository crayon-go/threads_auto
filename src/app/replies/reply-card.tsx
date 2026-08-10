'use client'

import { useState, useTransition } from 'react'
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
import { Button } from '@/components/button'
import { REPLY_STATUS_LABEL } from '@/lib/status'
import { draftNow, ignore, reset, setSpam, toggleHide, type ActionResult } from './actions'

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
  claudeReady: boolean
  canCallApi: boolean
}

export function ReplyCard(props: ReplyCardProps) {
  const [pending, startTransition] = useTransition()
  // 초안 생성은 30~60초 — 무시·숨기기와 로딩 표시를 공유하면 어느 게 도는지 알 수 없다
  const [drafting, startDraft] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)

  function run(fn: () => Promise<ActionResult>) {
    startTransition(async () => setResult(await fn()))
  }

  const { id, status, isSpam, hidden } = props
  const responded = status === 'responded'
  const canDraft = !responded && Boolean(props.text?.trim())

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
        <p className="mb-1.5 truncate border-l-2 border-border pl-2 text-xs text-muted-foreground">
          내 글: {props.rootText}
        </p>
      ) : null}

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
            내 답글 초안{props.draftStatusLabel ? ` · ${props.draftStatusLabel}` : ''}
          </p>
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
            disabled={!props.claudeReady || pending}
            title={
              props.claudeReady
                ? '상대 말을 받고 되질문하는 답글을 AI가 씁니다 (30~60초)'
                : 'Claude 키가 설정되지 않았습니다'
            }
            onClick={() => startDraft(async () => setResult(await draftNow(id)))}
          >
            {props.draftText ? '초안 다시' : '답글 초안'}
          </Button>
        ) : null}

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
          title={
            isSpam
              ? '스팸이 아니라고 표시합니다 — 자동 초안 대상으로 되돌아갑니다'
              : '스팸으로 표시합니다 — 자동 초안 대상에서 제외됩니다'
          }
          onClick={() => run(() => setSpam(id, !isSpam))}
        >
          {isSpam ? '스팸 아님' : '스팸 표시'}
        </Button>

        <Button
          size="sm"
          icon={hidden ? Eye : EyeOff}
          loading={pending}
          disabled={!props.canCallApi}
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
            onClick={() => run(() => reset(id))}
          >
            되돌리기
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            icon={Ban}
            loading={pending}
            onClick={() => run(() => ignore(id))}
          >
            무시
          </Button>
        )}
      </div>

      {drafting ? (
        <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
          대화 맥락을 읽고 되질문형 답글을 쓰는 중입니다. 보통 30~60초 걸립니다.
        </p>
      ) : null}

      {result ? (
        <div className="mt-2">
          <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
        </div>
      ) : null}
    </Card>
  )
}
