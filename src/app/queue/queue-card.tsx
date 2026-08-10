'use client'

import { useActionState, useCallback, useEffect, useState, useTransition } from 'react'
import { Ban, Check, Pencil, RefreshCw, Save, Send, X } from 'lucide-react'
import { Alert, Card, StatusBadge } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Input, Textarea } from '@/components/form'
import { MEDIA_TYPE_LABEL, POST_TYPE_LABEL, TEXT_LIMIT, validateTopicTag } from '@/lib/status'
import type { PostRow } from '@/lib/services/queue'
import { regenerateAction } from './actions'
import {
  approveAction,
  publishNowAction,
  rejectAction,
  updatePostAction,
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

export function QueueCard({
  post,
  canPublish,
  scheduledLabel,
}: {
  post: PostRow
  canPublish: boolean
  /** 서버에서 KST로 포맷한 문구 — 클라이언트에서 다시 계산하지 않는다 */
  scheduledLabel: string
}) {
  const [pending, startTransition] = useTransition()
  // 재생성은 30~60초 걸려서 다른 버튼과 로딩 표시를 공유하면 안 된다 —
  // 어느 작업이 돌고 있는지 화면에서 구분돼야 한다.
  const [regenerating, startRegenerate] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)
  const [editing, setEditing] = useState(false)

  function run(fn: () => Promise<ActionResult>) {
    startTransition(async () => setResult(await fn()))
  }

  // EditForm 의 effect 가 매 렌더마다 재실행되지 않도록 참조를 고정한다
  const closeEdit = useCallback(() => setEditing(false), [])

  const empty = !post.text
  const mocked = post.generated_by === 'mock'
  const angleLabel = post.angle ? ANGLE_LABEL[post.angle] : null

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
        {post.topic_tag ? (
          <span className="rounded-full bg-muted px-2 py-0.5 text-[13px] text-muted-foreground">
            #{post.topic_tag}
          </span>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground">{scheduledLabel}</span>
      </div>

      {mocked ? (
        <div className="mb-2">
          <Alert tone="warn" title="목업 문장입니다">
            Claude 키가 없을 때 생성된 자리표시 문장입니다. 그대로 게시하지 말고 다시 생성하거나
            직접 고쳐 주세요.
          </Alert>
        </div>
      ) : null}

      {editing ? (
        <EditForm post={post} onDone={closeEdit} />
      ) : (
        <>
          <p className="text-[15px] whitespace-pre-wrap">
            {post.text || (
              <span className="text-muted-foreground">
                아직 본문이 생성되지 않은 예약 슬롯입니다.
              </span>
            )}
          </p>
          {post.link_attachment ? (
            <p className="mt-1 truncate font-mono text-[13px] text-muted-foreground">
              링크 {post.link_attachment}
            </p>
          ) : null}

          <div className="mt-3 flex flex-wrap gap-1.5">
            <Button
              size="sm"
              variant="primary"
              icon={Check}
              loading={pending}
              disabled={empty}
              title={empty ? '본문이 없어 승인할 수 없습니다' : '다음 게시 주기에 올라갑니다'}
              onClick={() => run(() => approveAction(post.id))}
            >
              승인
            </Button>
            <Button
              size="sm"
              icon={Send}
              loading={pending}
              disabled={empty || !canPublish}
              title={canPublish ? '지금 바로 게시합니다' : '토큰을 먼저 등록하세요'}
              onClick={() => run(() => publishNowAction(post.id))}
            >
              바로 게시
            </Button>
            <Button size="sm" icon={Pencil} onClick={() => setEditing(true)}>
              수정
            </Button>
            <Button
              size="sm"
              icon={RefreshCw}
              loading={regenerating}
              disabled={pending}
              title={
                empty
                  ? 'AI로 본문을 생성합니다 (30~60초)'
                  : '같은 미디어로 본문만 다시 씁니다 (30~60초)'
              }
              onClick={() =>
                startRegenerate(async () => setResult(await regenerateAction(post.id)))
              }
            >
              {empty ? 'AI 생성' : '다시 생성'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={Ban}
              loading={pending}
              onClick={() => run(() => rejectAction(post.id))}
            >
              거절
            </Button>
          </div>

          {regenerating ? (
            <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
              본문을 쓰는 중입니다. 보통 30~60초 걸립니다.
            </p>
          ) : null}
        </>
      )}

      {result ? (
        <div className="mt-2">
          <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
        </div>
      ) : null}
    </Card>
  )
}

function EditForm({ post, onDone }: { post: PostRow; onDone: () => void }) {
  const [state, action] = useActionState<ActionResult | null, FormData>(updatePostAction, null)
  const [text, setText] = useState(post.text)
  const [tag, setTag] = useState(post.topic_tag ?? '')

  const len = [...text].length
  const over = len > TEXT_LIMIT
  const tagError = tag ? validateTopicTag(tag) : null

  // 저장에 성공하면 결과를 잠깐 보여 준 뒤 편집 모드를 닫는다
  useEffect(() => {
    if (!state?.ok) return
    const t = setTimeout(onDone, 800)
    return () => clearTimeout(t)
  }, [state, onDone])

  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="id" value={post.id} />
      <Field
        label="본문"
        htmlFor={`text-${post.id}`}
        error={over ? `${len}자 — ${TEXT_LIMIT}자를 넘었습니다` : undefined}
        hint={over ? undefined : `${len} / ${TEXT_LIMIT}자`}
      >
        <Textarea
          id={`text-${post.id}`}
          name="text"
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <div className="grid gap-2 md:grid-cols-2">
        <Field label="토픽 태그" htmlFor={`tag-${post.id}`} error={tagError ?? undefined}>
          <Input
            id={`tag-${post.id}`}
            name="topic_tag"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            maxLength={50}
          />
        </Field>
        <Field label="링크 첨부" htmlFor={`link-${post.id}`}>
          <Input
            id={`link-${post.id}`}
            name="link_attachment"
            type="url"
            defaultValue={post.link_attachment ?? ''}
            disabled={post.media_type !== 'TEXT'}
          />
        </Field>
      </div>

      {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}

      <div className="flex gap-1.5">
        <SubmitButton size="sm" icon={Save} disabled={over || Boolean(tagError)}>
          저장
        </SubmitButton>
        <Button size="sm" variant="ghost" type="button" icon={X} onClick={onDone}>
          취소
        </Button>
      </div>
    </form>
  )
}
