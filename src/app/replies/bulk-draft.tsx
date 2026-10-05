'use client'

import { useEffect, useRef, useTransition } from 'react'
import { Sparkles, Square } from 'lucide-react'
import { Button } from '@/components/button'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import type { BatchProgress } from '@/lib/services/background-work'
import { bulkDraftAction, stopDraftsAction } from './actions'

/**
 * 답글 초안을 여러 개 한꺼번에 만든다 — 전체 또는 내 글 하나 밑의 댓글만.
 *
 * 누르면 대기열에 넣고 바로 끝난다. 초안은 서버가 뒤에서 둘씩 만든다 — 화면이 요청을 붙잡고 있으면 그동안
 * 이 탭의 다른 버튼(답글 고치기 저장 등)까지 줄을 섰다. 진행률은 서버가 센 묶음(batch)으로 보여 주고,
 * 화면은 LiveRefresh 로 몇 초마다 다시 그린다. 새로고침하거나 다른 메뉴로 가도 서버에서 계속 만든다.
 */
type Scope = 'all' | number

function summary(b: BatchProgress): string {
  return [
    `${b.done}/${b.total}`,
    b.made ? `초안 ${b.made}` : '',
    b.skipped ? `응답 생략 ${b.skipped}` : '',
    b.flagged ? `주의·스팸 ${b.flagged}` : '',
    b.failed ? `실패 ${b.failed}` : '',
  ].filter(Boolean).join(' · ')
}

export function BulkDraftButton({ scope, ids, claudeReady, label, queued, batch }: {
  scope: Scope
  ids: number[]
  claudeReady: boolean
  label: string
  /** 대기 중이거나 만드는 중인 초안 요청 수 (모든 댓글) */
  queued: number
  batch: BatchProgress | null
}) {
  const { notify } = useActionNotice()
  const [pending, start] = useTransition()
  const busy = queued > 0
  const showsProgress = scope === 'all'

  // 대기열이 비면 마지막 묶음의 결과를 한 번 알린다
  const was = useRef(busy)
  useEffect(() => {
    if (showsProgress && was.current && !busy && batch) {
      notify({
        ok: batch.failed === 0,
        href: '/reply-queue',
        message: `답글 초안 ${batch.done < batch.total ? '만들기를 멈췄습니다' : '만들기를 마쳤습니다'}: ${summary(batch)}. 초안은 승인 대기입니다 — 카드의 '승인하고 게시' 를 눌러야 나갑니다.${batch.failed ? ' 실패한 댓글은 카드의 "답글 초안" 으로 다시 시도하세요.' : ''}`,
      })
    }
    was.current = busy
  }, [busy, batch, notify, showsProgress])

  function send(fn: () => Promise<{ ok: boolean; message: string }>) {
    start(async () => {
      try { notify(await fn()) } catch { notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
    })
  }

  if (busy && showsProgress) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5" aria-live="polite">
        <Button size="sm" variant="primary" loading disabled>
          초안 만드는 중 {batch && batch.done < batch.total ? summary(batch) : `남은 ${queued}개`}
        </Button>
        <Button size="sm" variant="ghost" icon={Square} disabled={pending} onClick={() => send(stopDraftsAction)}
          title="만드는 중인 것은 끝까지 만들고, 아직 시작하지 않은 요청은 취소합니다">
          멈추기
        </Button>
      </span>
    )
  }

  return (
    <Button
      size="sm"
      variant="primary"
      icon={Sparkles}
      loading={pending}
      disabled={!claudeReady || busy || pending || ids.length === 0}
      title={
        !claudeReady ? 'Claude 키가 설정되지 않았습니다'
          : busy ? '초안을 만드는 중입니다. 끝나면 다시 누를 수 있습니다'
            : ids.length === 0 ? '초안을 만들 댓글이 없습니다'
              : `초안이 없는 생성 대기 댓글 ${ids.length}개에 초안을 만듭니다. 판정 전인 댓글은 먼저 스팸·주의를 확인합니다. 초안마다 Claude 호출 비용이 들고, 모두 승인 대기로 남습니다.`
      }
      onClick={() => send(() => bulkDraftAction(ids))}
    >
      {label} {ids.length}개
    </Button>
  )
}
