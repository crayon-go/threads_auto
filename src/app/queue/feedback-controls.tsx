'use client'

import { useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { Button } from '@/components/button'
import { Input, Select } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import type { FeedbackKind, FeedbackView } from '@/lib/services/post-feedback'
import { feedbackAction, rewriteExpressionAction } from './actions'

export function FeedbackControls({ postId, revision, disabled, initial }: {
  postId: number; revision: number; disabled: boolean; initial?: FeedbackView
}) {
  const [pending, start] = useTransition()
  const [liked, setLiked] = useState(initial?.topicLiked ?? false)
  const [kind, setKind] = useState<FeedbackKind>(initial?.expression ?? 'expression_awkward')
  const [note, setNote] = useState(initial?.note ?? '')
  const [dirty, setDirty] = useState(false)
  useEffect(() => { setLiked(initial?.topicLiked ?? false) }, [initial?.topicLiked])
  useEffect(() => {
    if (!dirty) { setKind(initial?.expression ?? 'expression_awkward'); setNote(initial?.note ?? '') }
  }, [initial?.expression, initial?.note, dirty])
  const { notify } = useActionNotice()
  const run = (rewrite: boolean, feedback: FeedbackKind) => start(async () => {
    try {
      const result = rewrite ? await rewriteExpressionAction(postId, revision, feedback, note)
        : await feedbackAction(postId, revision, feedback, feedback === 'topic_like' ? '' : note)
      if (result.ok && feedback === 'topic_like') setLiked(true)
      notify(result)
    } catch { notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
  })
  return <div className="mt-3 flex flex-col gap-1.5 border-t border-border pt-2" aria-label="글 피드백">
    <Button size="sm" variant="ghost" disabled={disabled || pending || liked} onClick={() => run(false, 'topic_like')}>
      {liked ? '소재 좋아요 기록됨' : '소재는 좋아요'}
    </Button>
    <Select aria-label="개선할 표현" value={kind} disabled={disabled || pending} onChange={event => { setDirty(true); setKind(event.target.value as FeedbackKind) }}>
      <option value="expression_awkward">표현이 어색해요</option>
      <option value="expression_cliche">표현이 뻔해요</option>
      <option value="expression_forced">억지스러워요</option>
    </Select>
    <Input aria-label="표현 개선 메모" placeholder="어떤 표현인지 메모 (선택)" value={note} maxLength={300}
      disabled={disabled || pending} onChange={event => { setDirty(true); setNote(event.target.value) }} />
    <div className="flex flex-wrap gap-1">
      <Button size="sm" disabled={disabled || pending} onClick={() => run(false, kind)}>피드백 저장</Button>
      <Button size="sm" loading={pending} disabled={disabled} onClick={() => run(true, kind)}>소재 유지·표현만 다시쓰기</Button>
    </div>
    <Link className="text-xs text-primary underline" href={`/queue/feedback?post=${postId}`}>이 글 피드백 관리·취소</Link>
  </div>
}
