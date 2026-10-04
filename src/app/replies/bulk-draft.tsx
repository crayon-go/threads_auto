'use client'

import { useEffect, useSyncExternalStore } from 'react'
import { Sparkles, Square } from 'lucide-react'
import { Button } from '@/components/button'
import { useActionNotice } from '@/components/action-notice'
import { draftForBulk } from './actions'

/**
 * 답글 초안을 여러 개 한꺼번에 만든다 — 전체 또는 내 글 하나 밑의 댓글만.
 *
 * 초안 하나가 수십 초 걸려 서버 요청 하나에 다 몰면 진행도 멈춤도 없다. 화면이 댓글을 하나씩 보내고
 * 멈추면 다음 건을 보내지 않는다. 진행 상태는 모듈에 두어 다른 메뉴로 갔다 와도 이어진다 (새로고침하면 멈춘다).
 * 한 번에 하나의 묶음만 돈다 — 전체와 글별 버튼이 같은 댓글을 두 번 보내지 않게.
 */
const CONCURRENCY = 2

type Scope = 'all' | number
type Run = {
  scope: Scope
  total: number
  done: number
  made: number
  skipped: number
  flagged: number
  failed: number
  stopping: boolean
  finished: boolean
}

let current: Run | null = null
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
const update = (patch: Partial<Run>) => {
  if (!current) return
  current = { ...current, ...patch }
  listeners.forEach(fn => fn())
}

function summary(r: Run): string {
  return [
    `${r.done}/${r.total}`,
    r.made ? `초안 ${r.made}` : '',
    r.skipped ? `응답 생략 ${r.skipped}` : '',
    r.flagged ? `주의·스팸 ${r.flagged}` : '',
    r.failed ? `실패 ${r.failed}` : '',
  ].filter(Boolean).join(' · ')
}

async function start(scope: Scope, ids: number[], done: (r: Run) => void) {
  if (current && !current.finished) return
  current = { scope, total: ids.length, done: 0, made: 0, skipped: 0, flagged: 0, failed: 0, stopping: false, finished: false }
  listeners.forEach(fn => fn())
  let next = 0
  const worker = async () => {
    while (current && !current.stopping && next < ids.length) {
      const id = ids[next++]
      let outcome: Awaited<ReturnType<typeof draftForBulk>>['outcome']
      try { outcome = (await draftForBulk(id)).outcome }
      catch { outcome = 'failed' }
      update({ done: current!.done + 1, [outcome]: current![outcome] + 1 })
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker))
  update({ finished: true })
  done(current!)
}

export function BulkDraftButton({ scope, ids, claudeReady, label }: {
  scope: Scope
  ids: number[]
  claudeReady: boolean
  label: string
}) {
  const { notify } = useActionNotice()
  const run = useSyncExternalStore(subscribe, () => current, () => null)
  const busy = run !== null && !run.finished
  const mine = run?.scope === scope

  // 도는 중에 새로고침·탭 닫기를 하면 남은 댓글을 보내지 못한다
  useEffect(() => {
    if (!busy || !mine) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy, mine])

  if (busy && mine) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5" aria-live="polite">
        <Button size="sm" variant="primary" loading disabled>초안 만드는 중 {summary(run)}</Button>
        <Button size="sm" variant="ghost" icon={Square} disabled={run.stopping} onClick={() => update({ stopping: true })}
          title="보낸 요청은 끝까지 처리하고, 남은 댓글은 보내지 않습니다">
          {run.stopping ? '멈추는 중' : '멈추기'}
        </Button>
      </span>
    )
  }

  return (
    <Button
      size="sm"
      variant="primary"
      icon={Sparkles}
      disabled={!claudeReady || busy || ids.length === 0}
      title={
        !claudeReady ? 'Claude 키가 설정되지 않았습니다'
          : busy ? '다른 초안 묶음을 만드는 중입니다'
            : ids.length === 0 ? '초안을 만들 댓글이 없습니다'
              : `초안이 없는 답글 대기 댓글 ${ids.length}개에 초안을 만듭니다. 판정 전인 댓글은 먼저 스팸·주의를 확인합니다. 초안마다 Claude 호출 비용이 들고, 모두 승인 대기로 남습니다.`
      }
      onClick={() => start(scope, ids, (r) => notify({
        ok: r.failed === 0,
        href: '/reply-queue',
        message: `답글 초안 ${r.done < r.total ? '만들기를 멈췄습니다' : '만들기를 마쳤습니다'}: ${summary(r)}. 초안은 승인 대기입니다 — 카드의 '승인하고 게시' 를 눌러야 나갑니다.${r.failed ? ' 실패한 댓글은 카드의 "답글 초안" 으로 다시 시도하세요.' : ''}`,
      }))}
    >
      {label} {ids.length}개
    </Button>
  )
}
