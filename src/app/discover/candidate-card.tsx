'use client'

import { useState, useTransition } from 'react'
import { ArrowUpRight, Ban, MessageSquarePlus } from 'lucide-react'
import { Alert, Badge, Card } from '@/components/ui'
import { Button } from '@/components/button'
import { draftComment, skip, type ActionResult } from './actions'

const STATUS_LABEL: Record<string, string> = {
  found: '발굴',
  drafted: '초안 준비',
  responded: '댓글 완료',
  skipped: '건너뜀',
}

/**
 * 발굴된 남의 글 한 건.
 *
 * `ai_comment` 는 두 가지 용도를 겸한다 — 소통 가치 판단 근거이거나, 건너뛴 사유다.
 * 사람이 "왜 이 글은 초안이 없나" 를 화면에서 바로 알 수 있어야 해서 항상 보여 준다.
 */
export function CandidateCard(props: {
  id: number
  keyword: string
  author: string | null
  text: string | null
  permalink: string | null
  score: number | null
  aiComment: string | null
  status: string
  draftText: string | null
  approved: boolean
  claudeReady: boolean
}) {
  const [pending, startTransition] = useTransition()
  const [drafting, startDraft] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)

  const { id, status } = props
  const done = status === 'responded'
  const canDraft = !done && !props.draftText && Boolean(props.text?.trim())

  return (
    <Card as="article">
      <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-mono">#{props.keyword}</span>
        <span className="text-muted-foreground">
          {props.author ? `@${props.author}` : '비공개 사용자'}
        </span>
        <Badge tone={done ? 'success' : status === 'skipped' ? 'neutral' : 'info'}>
          {STATUS_LABEL[status] ?? status}
        </Badge>
        {props.score !== null ? (
          <span className="tnum ml-auto font-mono text-muted-foreground">
            소통 가치 {props.score.toFixed(2)}
          </span>
        ) : null}
      </div>

      <p className="text-[13px] whitespace-pre-wrap">{props.text ?? '(내용 없음)'}</p>

      {props.aiComment ? (
        <p className="mt-1.5 text-xs text-muted-foreground">{props.aiComment}</p>
      ) : null}

      {props.draftText ? (
        <div className="mt-2 rounded-[var(--radius-md)] bg-muted p-2">
          <p className="mb-1 text-xs font-semibold text-muted-foreground">내 댓글 초안</p>
          <p className="text-[13px] whitespace-pre-wrap">{props.draftText}</p>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-1.5">
        {canDraft ? (
          <Button
            size="sm"
            variant="primary"
            icon={MessageSquarePlus}
            loading={drafting}
            disabled={!props.approved || !props.claudeReady || pending}
            title={
              !props.approved
                ? '앱 심사 승인 전에는 남의 글에 댓글을 달 수 없습니다'
                : props.claudeReady
                  ? '내 경험 한 줄 + 되질문 형태로 AI가 씁니다 (30~60초)'
                  : 'Claude 키가 설정되지 않았습니다'
            }
            onClick={() => startDraft(async () => setResult(await draftComment(id)))}
          >
            댓글 초안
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

        {done || status === 'skipped' ? null : (
          <Button
            size="sm"
            variant="ghost"
            icon={Ban}
            loading={pending}
            onClick={() => startTransition(async () => setResult(await skip(id)))}
          >
            건너뛰기
          </Button>
        )}
      </div>

      {drafting ? (
        <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
          이 글에 남길 댓글을 쓰는 중입니다. 보통 30~60초 걸립니다.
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
