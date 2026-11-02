'use client'

/**
 * 인물 사진 여러 장을 골라 한 번에 '게시 확인' 한다.
 * 고르는 동안에는 카드를 누르면 비교 화면 대신 선택이 바뀐다 (asset-card 가 이 상태를 읽는다).
 */
import { createContext, useContext, useState, useTransition, type ReactNode } from 'react'
import { BadgeCheck, CheckSquare, X } from 'lucide-react'
import { Button } from '@/components/button'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { confirmPeopleAction } from './actions'

type Selection = { active: boolean; selected: Set<number>; toggle: (id: number) => void }
const SelectionContext = createContext<Selection>({ active: false, selected: new Set(), toggle: () => {} })

export const useConfirmSelection = () => useContext(SelectionContext)

/** confirmable: 이 페이지에서 확인할 수 있는 인물 사진 (변형본 있음·미확인·미사용) */
export function ConfirmSelection({ confirmable, children }: { confirmable: number[]; children: ReactNode }) {
  const { notify } = useActionNotice()
  const [active, setActive] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [pending, start] = useTransition()

  const toggle = (id: number) => {
    if (!confirmable.includes(id)) return
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const stop = () => { setActive(false); setSelected(new Set()) }
  const send = () => start(async () => {
    try {
      const r = await confirmPeopleAction([...selected])
      notify(r)
      // 실패한 사진만 골라 둔 채로 남긴다 — 이유를 보고 다시 시도할 수 있게
      if (r.failed.length) setSelected(new Set(r.failed))
      else stop()
    } catch {
      notify({ ok: false, message: ACTION_NETWORK_ERROR })
    }
  })

  return (
    <SelectionContext.Provider value={{ active, selected, toggle }}>
      {confirmable.length ? (
        // 고르는 동안에는 스크롤해도 확인 버튼이 보이게 머리글 바로 아래에 붙인다
        <div className={`mb-2 flex flex-wrap items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-2 ${
          active ? 'sticky top-[calc(var(--header-height)+8px)] z-20 border border-primary/30 bg-card shadow-[var(--shadow-md)]' : 'bg-muted'}`}>
          {active ? (
            <>
              <span className="tnum text-[15px] font-semibold">{selected.size}장 선택</span>
              <span className="text-xs text-muted-foreground">사진을 눌러 고르세요</span>
              <span className="ml-auto flex flex-wrap gap-1.5">
                <Button size="sm" variant="ghost" icon={CheckSquare} disabled={pending}
                  onClick={() => setSelected(selected.size === confirmable.length ? new Set() : new Set(confirmable))}>
                  {selected.size === confirmable.length ? '모두 해제' : `이 페이지 모두 선택 (${confirmable.length})`}
                </Button>
                <Button size="sm" variant="primary" icon={BadgeCheck} loading={pending} disabled={selected.size === 0} onClick={send}>
                  {selected.size}장 게시 확인
                </Button>
                <Button size="sm" variant="ghost" icon={X} aria-label="고르기 취소" disabled={pending} onClick={stop} />
              </span>
            </>
          ) : (
            <>
              <span className="text-[15px]">
                확인 전 인물 사진 <b className="tnum">{confirmable.length}장</b>
              </span>
              <Button size="sm" icon={BadgeCheck} className="ml-auto" onClick={() => setActive(true)}>
                여러 장 골라 확인
              </Button>
            </>
          )}
        </div>
      ) : null}
      {children}
    </SelectionContext.Provider>
  )
}
