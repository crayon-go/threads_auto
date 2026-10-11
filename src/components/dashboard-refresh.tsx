'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useTransition, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'

const RefreshContext = createContext<(() => void) | null>(null)

/** Batch nearby completion notifications and serialize full-page refreshes. */
export function DashboardRefreshProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const pendingRef = useRef(false)
  const dirty = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  const schedule = useCallback(() => {
    dirty.current = true
    if (pendingRef.current || timer.current) return
    timer.current = setTimeout(() => {
      timer.current = null
      if (!mounted.current) return
      dirty.current = false
      pendingRef.current = true
      startTransition(() => router.refresh())
    }, 100)
  }, [router])
  useEffect(() => {
    pendingRef.current = pending
    if (!pending && dirty.current) schedule()
  }, [pending, schedule])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])
  return <RefreshContext.Provider value={schedule}>{children}</RefreshContext.Provider>
}

export function useDashboardRefresh() {
  const shared = useContext(RefreshContext)
  const router = useRouter()
  const fallback = useCallback(() => router.refresh(), [router])
  return shared ?? fallback
}
