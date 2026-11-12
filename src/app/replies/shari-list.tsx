'use client'

/**
 * 받은 댓글 '스하리' 칸 — 반하리 갈 사람 목록. 프로필을 열어 반하리를 하고 '반하리 완료' 를 누른다.
 * 누르면 바로 '다 한 사람' 으로 내려간다 (서버 응답을 기다리지 않는다, 실패하면 되돌린다).
 */
import { useState, useTransition } from 'react'
import { ArrowUpRight, Check, HeartHandshake, RotateCcw } from 'lucide-react'
import { Button, buttonClass } from '@/components/button'
import type { ShariPerson } from '@/lib/services/shari-comments'
import { markBanhariAction } from './actions'

const profileUrl = (author: string) => `https://www.threads.com/@${encodeURIComponent(author)}`

export function ShariList({ people, timeLabels }: { people: ShariPerson[]; timeLabels: Record<number, string> }) {
  const [done, setDone] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(people.map((p) => [keyOf(p), p.doneAt !== null])))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function mark(p: ShariPerson, next: boolean) {
    const key = keyOf(p)
    setDone((d) => ({ ...d, [key]: next }))
    setError(null)
    startTransition(async () => {
      const r = await markBanhariAction(p.comments.map((c) => c.id), next).catch(() => ({ ok: false, message: '저장 응답을 확인하지 못했습니다.' }))
      if (!r.ok) { setDone((d) => ({ ...d, [key]: !next })); setError(r.message) }
    })
  }

  const todo = people.filter((p) => !done[keyOf(p)])
  const finished = people.filter((p) => done[keyOf(p)])

  return (
    <div className="flex flex-col gap-3">
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <section className="rounded-[var(--radius-lg)] border border-border bg-card p-4">
        <h2 className="mb-3 flex items-center gap-2 text-[17px] font-bold">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-pink-100 text-pink-600"><HeartHandshake size={16} aria-hidden /></span>
          반하리 갈 사람 <span className="tnum font-mono text-pink-600">{todo.length}</span>
          <span className="text-xs font-normal text-muted-foreground">먼저 와 준 사람부터</span>
        </h2>
        {todo.length === 0 ? <p className="text-[15px] text-muted-foreground">반하리 갈 사람이 없습니다.</p> : (
          <ul className="flex flex-col gap-2">
            {todo.map((p) => <Person key={keyOf(p)} p={p} timeLabels={timeLabels} done={false} pending={pending} onMark={mark} />)}
          </ul>
        )}
      </section>

      {finished.length ? (
        <details className="group rounded-[var(--radius-lg)] border border-border bg-card p-4">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-[15px] font-semibold text-muted-foreground [&::-webkit-details-marker]:hidden">
            <Check size={15} aria-hidden className="text-green-600" />반하리 다 한 사람 <span className="tnum font-mono">{finished.length}</span>
          </summary>
          <ul className="mt-3 flex flex-col gap-2">
            {finished.map((p) => <Person key={keyOf(p)} p={p} timeLabels={timeLabels} done pending={pending} onMark={mark} />)}
          </ul>
        </details>
      ) : null}
    </div>
  )
}

const keyOf = (p: ShariPerson) => p.author ?? `#${p.comments[0].id}`

function Person({ p, timeLabels, done, pending, onMark }: {
  p: ShariPerson; timeLabels: Record<number, string>; done: boolean; pending: boolean; onMark: (p: ShariPerson, next: boolean) => void
}) {
  const latest = p.comments[0]
  return (
    <li className={`flex flex-wrap items-center gap-3 rounded-[var(--radius-md)] border-l-4 px-3 py-2.5 ${done ? 'border-l-green-500 bg-muted/60' : 'border-l-pink-500 bg-pink-50/60'}`}>
      <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[15px] font-bold text-white ${done ? 'bg-slate-400' : 'bg-pink-500'}`} aria-hidden>
        {(p.author ?? '?').slice(0, 1).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 text-[15px]">
          <b>{p.author ? `@${p.author}` : '비공개 계정'}</b>
          <span className="text-xs text-muted-foreground">{timeLabels[latest.id]}{p.comments.length > 1 ? ` · 스하리 댓글 ${p.comments.length}개` : ''}</span>
        </span>
        <span className="line-clamp-2 text-[14px] text-muted-foreground">{latest.text}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {p.author ? (
          <a href={profileUrl(p.author)} target="_blank" rel="noreferrer noopener" className={buttonClass('secondary', 'sm')}>
            프로필 열기<ArrowUpRight size={13} aria-hidden />
          </a>
        ) : latest.permalink ? (
          <a href={latest.permalink} target="_blank" rel="noreferrer noopener" className={buttonClass('secondary', 'sm')}>
            댓글 열기<ArrowUpRight size={13} aria-hidden />
          </a>
        ) : null}
        {done ? (
          <Button size="sm" variant="ghost" icon={RotateCcw} disabled={pending} onClick={() => onMark(p, false)}>되돌리기</Button>
        ) : (
          <Button size="sm" variant="primary" icon={Check} disabled={pending} onClick={() => onMark(p, true)}>반하리 완료</Button>
        )}
      </span>
    </li>
  )
}
