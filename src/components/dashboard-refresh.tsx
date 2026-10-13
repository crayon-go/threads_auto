'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useTransition, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'

const RefreshContext = createContext<(() => void) | null>(null)

/** Batch nearby completion notifications and serialize full-page refreshes. */
export function DashboardRefreshProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const navigating = useRef(false)
  const navigationTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [pending, startTransition] = useTransition()
  const pendingRef = useRef(false)
  const dirty = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  const schedule = useCallback(() => {
    dirty.current = true
    if (navigating.current || pendingRef.current || timer.current) return
    timer.current = setTimeout(() => {
      timer.current = null
      if (!mounted.current || navigating.current) return
      dirty.current = false
      pendingRef.current = true
      startTransition(() => router.refresh())
    }, 100)
  }, [router])
  useEffect(() => {
    const click = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null
      if (!(link instanceof HTMLAnchorElement) || link.target === '_blank' || link.hasAttribute('download')) return
      const target = new URL(link.href)
      if (target.origin !== location.origin || target.pathname + target.search === location.pathname + location.search) return
      navigating.current = true
      if (timer.current) { clearTimeout(timer.current); timer.current = null }
      if (navigationTimer.current) clearTimeout(navigationTimer.current)
      // Failed/cancelled navigation must not suspend updates forever.
      navigationTimer.current = setTimeout(() => {
        navigating.current = false
        if (dirty.current) schedule()
      }, 10_000)
    }
    document.addEventListener('click', click, true)
    return () => document.removeEventListener('click', click, true)
  }, [schedule])
  useEffect(() => {
    if (navigationTimer.current) clearTimeout(navigationTimer.current)
    navigationTimer.current = setTimeout(() => {
      navigating.current = false
      if (dirty.current) schedule()
    }, 500)
    return () => { if (navigationTimer.current) clearTimeout(navigationTimer.current) }
  }, [pathname, schedule])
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
