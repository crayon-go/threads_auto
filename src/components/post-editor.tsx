'use client'

import { useActionState, useState } from 'react'
import { Save, X } from 'lucide-react'
import { updatePostAction, type ActionResult } from '@/app/posts/actions'
import type { PostRow } from '@/lib/services/queue'
import { TEXT_LIMIT, validateTopicTag } from '@/lib/status'
import { parseDbTime } from '@/lib/time'
import { ACTION_NETWORK_ERROR, useActionNotice } from './action-notice'
import { Button, SubmitButton } from './button'
import { Field, Input, Textarea } from './form'
import { Alert } from './ui'

export function PostEditor({ post, onDone, disabled = false }: {
  post: PostRow
  onDone: () => void
  disabled?: boolean
}) {
  const { notify } = useActionNotice()
  // Keep the revision paired with the inputs even if a server refresh replaces the props.
  const [revision] = useState(post.content_revision)
  const [text, setText] = useState(post.text)
  const [tag, setTag] = useState(post.topic_tag ?? '')
  const [link, setLink] = useState(post.link_attachment ?? '')
  const [scheduled, setScheduled] = useState(() => {
    const time = parseDbTime(post.scheduled_at)?.getTime() ?? NaN
    return time > Date.now() ? new Date(time + 9 * 60 * 60 * 1000).toISOString().slice(0, 16) : ''
  })
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    let result: ActionResult
    try { result = await updatePostAction(prev, data) }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    notify({ ...result, postId: post.id, ...(result.ok ? { href: `/queue?post=${post.id}#post-${post.id}` } : {}) })
    if (result.ok) onDone()
    return result
  }, null)
  const len = [...text].length
  const over = len > TEXT_LIMIT
  const tagError = tag ? validateTopicTag(tag) : null
  const locked = disabled || saving

  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="id" value={post.id} />
      <input type="hidden" name="revision" value={revision} />
      <Field label="본문" htmlFor={`text-${post.id}`} error={over ? `${len}자 / ${TEXT_LIMIT}자를 넘었습니다` : undefined} hint={over ? undefined : `${len} / ${TEXT_LIMIT}자`}>
        <Textarea id={`text-${post.id}`} name="text" rows={4} value={text} readOnly={locked} onChange={(e) => setText(e.target.value)} />
      </Field>
      <div className="grid gap-2 md:grid-cols-2">
        <Field label="토픽 태그" htmlFor={`tag-${post.id}`} error={tagError ?? undefined}>
          <Input id={`tag-${post.id}`} name="topic_tag" value={tag} readOnly={locked} onChange={(e) => setTag(e.target.value)} maxLength={50} />
        </Field>
        <Field label="링크 첨부" htmlFor={`link-${post.id}`}>
          <Input id={`link-${post.id}`} name="link_attachment" type="url" value={link} readOnly={locked || post.media_type !== 'TEXT'} onChange={(e) => setLink(e.target.value)} />
        </Field>
      </div>
      <Field label="예약 시각 (KST, 선택)" htmlFor={`scheduled-${post.id}`} hint="비워 두면 예약 시각 없이 저장합니다. 저장 후 승인 대기로 돌아갑니다.">
        <Input id={`scheduled-${post.id}`} name="scheduled_at" type="datetime-local" value={scheduled} readOnly={locked} onChange={(e) => setScheduled(e.target.value)} />
      </Field>
      {post.content_revision !== revision ? <Alert tone="warn">다른 곳에서 글이 변경됐습니다. 입력은 유지했습니다. 취소 후 최신 내용을 확인하세요.</Alert> : null}
      {state && !state.ok ? <Alert tone="danger">{state.message}</Alert> : null}
      <div className="flex gap-1.5">
        <SubmitButton size="sm" icon={Save} disabled={locked || over || Boolean(tagError)}>저장</SubmitButton>
        <Button size="sm" variant="ghost" type="button" icon={X} disabled={saving} onClick={onDone}>취소</Button>
      </div>
    </form>
  )
}
