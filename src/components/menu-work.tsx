'use client'

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useDashboardStatus } from './dashboard-status'
import { useStatusPoll } from './use-status-poll'
import type { MenuWorkStatus } from '@/lib/services/menu-work-status'

const MenuWorkContext = createContext<MenuWorkStatus>({})

export function MenuWorkProvider({ initial, children }: { initial: MenuWorkStatus; children: ReactNode }) {
  const read = useDashboardStatus()
  const [work, setWork] = useState(initial)
  const alive = useRef(true)
  useEffect(() => { setWork(initial) }, [initial])
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // One small lookup for all menus, including work started in another tab or by the scheduler.
  useStatusPoll(true, 3000, async () => {
    const next = await read<MenuWorkStatus>('menu')
    if (!alive.current) return
    setWork((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next)
  }, false)
  return <MenuWorkContext.Provider value={work}>{children}</MenuWorkContext.Provider>
}

export const useMenuWork = () => useContext(MenuWorkContext)
