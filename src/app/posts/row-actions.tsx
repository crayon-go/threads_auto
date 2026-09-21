'use client'

import { useActionState, useState, useTransition, type ReactNode } from 'react'
import { CornerDownRight, Pencil, Send, Sparkles, Trash2 } from 'lucide-react'
import { Alert, Td } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Input, Textarea } from '@/components/form'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { PostEditor } from '@/components/post-editor'
import { MediaStrip } from '@/components/media-strip'
import type { PostMediaView } from '@/lib/media/post-preview'
import type { PostRow as PostData } from '@/lib/services/queue'
import { TEXT_LIMIT } from '@/lib/status'
import type { PostStatus } from '@/lib/status'
import { generateSelfThreadAction } from '../queue/actions'
import {
  createThreadAction,
  deleteAction,
  publishNowAction,
  withdrawApprovalAction,
  recoverPublicationAction,
  type ActionResult,
} from './actions'

/**
 * 게시물 한 줄 + 필요할 때 펼쳐지는 두 번째 줄.
 * 이어쓰기 폼과 결과 메시지는 좁은 셀 안이 아니라 행 전체 폭을 쓰도록 분리했다.
 */
export function PostRow({
  post,
  media,
  postId,
  status,
  contentRevision,
  generationRunning,
  publicationUncertain,
  canPublish,
  hasMediaId,
  claudeReady,
  columnCount,
  children,
}: {
  post: PostData
  media: PostMediaView[]
  postId: number
  status: PostStatus
  contentRevision: number
  generationRunning: boolean
  publicationUncertain: boolean
  canPublish: boolean
  hasMediaId: boolean
  claudeReady: boolean
  /** 펼쳐지는 줄이 표 전체를 덮도록 — 동작 열까지 포함한 열 개수 */
  columnCount: number
  /** 서버에서 렌더한 앞쪽 셀들 */
  children: ReactNode
}) {
  const { notify } = useActionNotice()
  const [pending, startTransition] = useTransition()
  // AI 이어쓰기는 수십 초 걸려서 게시·삭제와 로딩 표시를 나눈다
  const [generating, startGenerate] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)
  const [threadOpen, setThreadOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [editing, setEditing] = useState(false)

  const publishable = ['draft', 'pending', 'approved', 'failed', 'rejected'].includes(status) && !generationRunning && !publicationUncertain
  const deletable = publishable
  const busy = pending || generating || editing

  async function report(fn: () => Promise<ActionResult>, draft = false) {
    let result: ActionResult
    try { result = await fn() }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    setResult(result)
    notify({ ...result, ...(draft ? (result.postId ? { href: `/queue?post=${result.postId}#post-${result.postId}` } : {}) : { postId: result.postId ?? postId }) })
    return result
  }

  function run(fn: () => Promise<ActionResult>) {
    if (busy) return
    startTransition(async () => {
      await report(fn)
      setConfirmDelete(false)
    })
  }

  const expanded = editing || threadOpen || generating || Boolean(result && !result.ok) || publicationUncertain || generationRunning

  return (
    <>
      <tr id={`post-${postId}`} className="transition-colors hover:bg-muted">
        {children}
        <Td align="right" className="py-1">
          <div className="flex flex-wrap justify-end gap-1">
            {publishable ? (
              <Button
                size="sm"
                icon={Send}
                loading={pending}
                disabled={!canPublish || busy}
                title={canPublish ? '승인하고 바로 게시합니다' : '토큰을 먼저 등록하세요'}
                onClick={() => run(() => publishNowAction(postId, contentRevision))}
              >
                게시
              </Button>
            ) : null}
            {publishable ? <Button size="sm" icon={Pencil} disabled={busy || threadOpen} onClick={() => setEditing(true)}>수정</Button> : null}
            {status === 'approved' && publishable ? (
              <Button size="sm" disabled={busy} onClick={() => run(() => withdrawApprovalAction(postId, contentRevision))}>승인 철회</Button>
            ) : null}

            {hasMediaId && status === 'published' && !publicationUncertain && !generationRunning ? (
              <>
                <Button
                  size="sm"
                  icon={CornerDownRight}
                  disabled={busy || threadOpen}
                  onClick={() => setThreadOpen(true)}
                  title="이 글에 스레드를 이어 씁니다"
                >
                  이어쓰기
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Sparkles}
                  loading={generating}
                  disabled={!claudeReady || busy || threadOpen}
                  title={
                    claudeReady
                      ? '원글을 읽고 이어쓸 내용을 AI가 씁니다 (30~60초)'
                      : 'Claude 키가 설정되지 않았습니다'
                  }
                  onClick={() =>
                    startGenerate(async () => {
                      await report(() => generateSelfThreadAction(postId), true)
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
                  disabled={busy}
                  onClick={() => run(() => deleteAction(postId, contentRevision))}
                >
                  정말 삭제
                </Button>
              ) : (
                <Button size="sm" variant="ghost" icon={Trash2} disabled={busy} onClick={() => setConfirmDelete(true)}>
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
              {publicationUncertain ? (
                <RecoveryPanel post={post} media={media} />
              ) : generationRunning ? (
                <p role="status" className="text-xs text-muted-foreground">본문을 생성 중입니다. 완료 후 내용을 확인하고 승인하세요.</p>
              ) : null}
              {generating ? (
                <p aria-live="polite" className="text-xs text-muted-foreground">
                  원글을 읽고 이어쓸 내용을 쓰는 중입니다. 보통 30~60초 걸립니다.
                </p>
              ) : null}
              {result && !result.ok ? (
                <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
              ) : null}
              {editing ? <PostEditor post={post} onDone={() => setEditing(false)} disabled={!publishable || pending || generating} /> : null}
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
  const { notify } = useActionNotice()
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    let result: ActionResult
    try { result = await createThreadAction(prev, data) }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    notify({ ...result, href: result.postId ? `/queue?post=${result.postId}#post-${result.postId}` : '/posts' })
    if (result.ok) onDone()
    return result
  }, null)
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
          readOnly={saving}
          onChange={(e) => setText(e.target.value)}
          placeholder="원글에 덧붙일 내용. 대화를 이어가는 질문으로 끝내면 반응이 좋습니다."
        />
      </Field>
      {state && !state.ok ? <Alert tone="danger">{state.message}</Alert> : null}
      <div className="flex gap-1">
        <SubmitButton size="sm" icon={CornerDownRight} disabled={len === 0 || len > TEXT_LIMIT}>
          초안 만들기
        </SubmitButton>
        <Button size="sm" variant="ghost" type="button" disabled={saving} onClick={onDone}>
          닫기
        </Button>
      </div>
    </form>
  )
}

function RecoveryPanel({ post, media }: { post: PostData; media: PostMediaView[] }) {
  const { notify } = useActionNotice()
  const [source] = useState({ post, media })
  const [identifier, setIdentifier] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    if (data.get('confirmed') !== 'on') return { ok: false, message: 'Threads에서 본문과 첨부가 같은 게시물인지 먼저 확인하세요.' }
    let result: ActionResult
    try { result = await recoverPublicationAction(prev, data) }
    catch { result = { ok: false, message: ACTION_NETWORK_ERROR } }
    notify({ ...result, postId: source.post.id })
    return result
  }, null)
  return (
    <section className="flex flex-col gap-2" aria-label="게시 기록 연결">
      <Alert tone="warn" title="게시 결과 확인 필요">
        Threads에 이미 올라갔을 수 있어 재게시·수정·삭제를 막았습니다. 찾지 못했으면 재게시하지 마세요. 이 작업은 확인한 게시 기록만 연결하며 다시 전송하지 않습니다.
      </Alert>
      <p className="text-xs font-semibold">확인할 원본 본문·첨부</p>
      <p className="whitespace-pre-wrap break-words">{source.post.text || '(본문 없음)'}</p>
      {source.media.length ? <MediaStrip items={source.media} /> : <p className="text-xs text-muted-foreground">첨부 미리보기 없음 · {source.post.media_type}</p>}
      {source.post.topic_tag ? <p className="text-xs">#{source.post.topic_tag}</p> : null}
      {source.post.link_attachment ? <p className="break-all text-xs">링크 {source.post.link_attachment}</p> : null}
      <form action={action}>
        <input type="hidden" name="id" value={source.post.id} />
        <input type="hidden" name="revision" value={source.post.content_revision} />
        <fieldset disabled={saving || Boolean(state?.ok) || post.status === 'publishing' || Boolean(post.generation_token)} className="flex flex-col gap-2">
          <Field label="내 Threads 게시물 URL 또는 숫자 미디어 ID" htmlFor={`recovery-${post.id}`}>
            <Input id={`recovery-${post.id}`} name="identifier" required value={identifier} onChange={(e) => setIdentifier(e.target.value)} placeholder="https://www.threads.net/@.../post/..." />
          </Field>
          <label className="flex items-start gap-2 text-[15px]">
            <input type="checkbox" name="confirmed" required checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-1 accent-[var(--c-primary)]" />
            Threads에서 본문·첨부가 같은 게시물임을 확인했습니다
          </label>
          {state && !state.ok ? <Alert tone="danger">{state.message}</Alert> : null}
          <div><SubmitButton size="sm" disabled={!confirmed || !identifier.trim() || saving || Boolean(state?.ok)}>게시 기록 연결</SubmitButton></div>
        </fieldset>
      </form>
    </section>
  )
}
