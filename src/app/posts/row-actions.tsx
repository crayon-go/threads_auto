'use client'

import { useActionState, useState, useTransition, type ReactNode } from 'react'
import { CornerDownRight, Send, Sparkles, Trash2 } from 'lucide-react'
import { Alert, Td } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Textarea } from '@/components/form'
import { TEXT_LIMIT } from '@/lib/status'
import type { PostStatus } from '@/lib/status'
import { generateSelfThreadAction } from '../queue/actions'
import {
  createThreadAction,
  deleteAction,
  publishNowAction,
  type ActionResult,
} from './actions'

/**
 * 게시물 한 줄 + 필요할 때 펼쳐지는 두 번째 줄.
 * 이어쓰기 폼과 결과 메시지는 좁은 셀 안이 아니라 행 전체 폭을 쓰도록 분리했다.
 */
export function PostRow({
  postId,
  status,
  canPublish,
  hasMediaId,
  claudeReady,
  columnCount,
  children,
}: {
  postId: number
  status: PostStatus
  canPublish: boolean
  hasMediaId: boolean
  claudeReady: boolean
  /** 펼쳐지는 줄이 표 전체를 덮도록 — 동작 열까지 포함한 열 개수 */
  columnCount: number
  /** 서버에서 렌더한 앞쪽 셀들 */
  children: ReactNode
}) {
  const [pending, startTransition] = useTransition()
  // AI 이어쓰기는 수십 초 걸려서 게시·삭제와 로딩 표시를 나눈다
  const [generating, startGenerate] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)
  const [threadOpen, setThreadOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const publishable = status !== 'published' && status !== 'publishing'
  const deletable = publishable

  function run(fn: () => Promise<ActionResult>) {
    startTransition(async () => {
      setResult(await fn())
      setConfirmDelete(false)
    })
  }

  const expanded = threadOpen || generating || Boolean(result)

  return (
    <>
      <tr className="transition-colors hover:bg-muted">
        {children}
        <Td align="right" className="py-1">
          <div className="flex flex-wrap justify-end gap-1">
            {publishable ? (
              <Button
                size="sm"
                icon={Send}
                loading={pending}
                disabled={!canPublish}
                title={canPublish ? '승인하고 바로 게시합니다' : '토큰을 먼저 등록하세요'}
                onClick={() => run(() => publishNowAction(postId))}
              >
                게시
              </Button>
            ) : null}

            {hasMediaId ? (
              <>
                <Button
                  size="sm"
                  icon={CornerDownRight}
                  onClick={() => setThreadOpen((v) => !v)}
                  title="이 글에 스레드를 이어 씁니다"
                >
                  이어쓰기
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Sparkles}
                  loading={generating}
                  disabled={!claudeReady}
                  title={
                    claudeReady
                      ? '원글을 읽고 이어쓸 내용을 AI가 씁니다 (30~60초)'
                      : 'Claude 키가 설정되지 않았습니다'
                  }
                  onClick={() =>
                    startGenerate(async () => {
                      setResult(await generateSelfThreadAction(postId))
                    })
                  }
                >
                  AI 이어쓰기
                </Button>
              </>
            ) : null}

            {deletable ? (
              confirmDelete ? (
                <Button
                  size="sm"
                  variant="destructive"
                  icon={Trash2}
                  loading={pending}
                  onClick={() => run(() => deleteAction(postId))}
                >
                  정말 삭제
                </Button>
              ) : (
                <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirmDelete(true)}>
                  삭제
                </Button>
              )
            ) : null}
          </div>
        </Td>
      </tr>

      {expanded ? (
        <tr>
          <td colSpan={columnCount} className="border-b border-border bg-muted px-2 py-2">
            <div className="flex flex-col gap-2">
              {generating ? (
                <p aria-live="polite" className="text-xs text-muted-foreground">
                  원글을 읽고 이어쓸 내용을 쓰는 중입니다. 보통 30~60초 걸립니다.
                </p>
              ) : null}
              {result ? (
                <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
              ) : null}
              {threadOpen ? (
                <ThreadForm parentPostId={postId} onDone={() => setThreadOpen(false)} />
              ) : null}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  )
}

function ThreadForm({ parentPostId, onDone }: { parentPostId: number; onDone: () => void }) {
  const [state, action] = useActionState<ActionResult | null, FormData>(createThreadAction, null)
  const [text, setText] = useState('')
  const len = [...text].length

  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="parent_post_id" value={parentPostId} />
      <Field
        label="이어쓸 내용"
        htmlFor={`thread-${parentPostId}`}
        hint={`${len} / ${TEXT_LIMIT}자 · 승인 큐에 초안으로 저장됩니다`}
      >
        <Textarea
          id={`thread-${parentPostId}`}
          name="text"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="원글에 덧붙일 내용. 대화를 이어가는 질문으로 끝내면 반응이 좋습니다."
        />
      </Field>
      {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}
      <div className="flex gap-1">
        <SubmitButton size="sm" icon={CornerDownRight} disabled={len === 0 || len > TEXT_LIMIT}>
          초안 만들기
        </SubmitButton>
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          닫기
        </Button>
      </div>
    </form>
  )
}
