'use client'

import { useActionState, useState, useTransition } from 'react'
import { PenLine, Send, Sparkles } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Checkbox, Field, Input, Textarea } from '@/components/form'
import { Button, SubmitButton } from '@/components/button'
import { TEXT_LIMIT, validateTopicTag } from '@/lib/status'
import { suggestTagAction } from '../queue/actions'
import { createPostAction, type ActionResult } from './actions'

export function ComposeForm({
  canPublish,
  claudeReady,
}: {
  canPublish: boolean
  claudeReady: boolean
}) {
  const [state, action] = useActionState<ActionResult | null, FormData>(createPostAction, null)
  const [text, setText] = useState('')
  const [tag, setTag] = useState('')
  const [now, setNow] = useState(false)
  const [suggesting, startSuggest] = useTransition()
  const [suggestError, setSuggestError] = useState<string | null>(null)

  const len = [...text].length
  const over = len > TEXT_LIMIT
  const tagError = tag ? validateTopicTag(tag) : null

  function suggestTag() {
    setSuggestError(null)
    startSuggest(async () => {
      const r = await suggestTagAction(text)
      if (r.ok) setTag(r.tag ?? '')
      else setSuggestError(r.message)
    })
  }

  return (
    <Card as="section">
      <CardTitle icon={PenLine}>수동 작성</CardTitle>

      <form action={action} className="flex flex-col gap-3" key={state?.ok ? 'reset' : 'edit'}>
        <Field
          label="본문"
          htmlFor="text"
          error={over ? `${len}자 — ${TEXT_LIMIT}자를 넘었습니다` : undefined}
          hint={over ? undefined : `${len} / ${TEXT_LIMIT}자`}
        >
          <Textarea
            id="text"
            name="text"
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="오늘 있었던 일이나 물어보고 싶은 것을 적어 보세요."
          />
        </Field>

        <div className="grid gap-3 md:grid-cols-2">
          <Field
            label="토픽 태그 (선택)"
            htmlFor="topic_tag"
            error={tagError ?? suggestError ?? undefined}
            hint={
              tagError || suggestError
                ? undefined
                : '게시물당 1개. 마침표(.)와 앰퍼샌드(&)는 쓸 수 없습니다.'
            }
          >
            <div className="flex gap-1.5">
              <Input
                id="topic_tag"
                name="topic_tag"
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                maxLength={50}
                placeholder="홈트"
              />
              <Button
                type="button"
                size="sm"
                icon={Sparkles}
                loading={suggesting}
                disabled={!claudeReady || len === 0}
                title={
                  !claudeReady
                    ? 'Claude 키가 설정되지 않았습니다'
                    : len === 0
                      ? '본문을 먼저 입력하세요'
                      : '본문을 보고 태그를 제안합니다'
                }
                onClick={suggestTag}
                className="shrink-0"
              >
                제안
              </Button>
            </div>
          </Field>
          <Field
            label="링크 첨부 (선택)"
            htmlFor="link_attachment"
            hint="텍스트 게시물에만 붙습니다. 클릭수가 분석에 집계됩니다."
          >
            <Input
              id="link_attachment"
              name="link_attachment"
              type="url"
              placeholder="https://..."
            />
          </Field>
        </div>

        <div className="rounded-[var(--radius-md)] border border-border bg-muted p-2.5">
          <Checkbox
            name="publish_now"
            label="지금 바로 게시"
            description="끄면 승인 큐에 저장됩니다. 켜면 Threads 처리 대기 때문에 30초 이상 걸릴 수 있습니다."
            checked={now}
            onCheckedChange={setNow}
          />
        </div>

        {now && !canPublish ? (
          <Alert tone="warn">
            토큰이 없어 즉시 게시할 수 없습니다. 설정에서 토큰을 등록하세요.
          </Alert>
        ) : null}

        {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}

        <div>
          <SubmitButton icon={Send} disabled={over || Boolean(tagError) || len === 0}>
            {now ? '작성하고 게시' : '승인 큐에 저장'}
          </SubmitButton>
        </div>
      </form>
    </Card>
  )
}
