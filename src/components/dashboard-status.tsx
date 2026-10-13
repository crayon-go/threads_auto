'use client'

import { createContext, useCallback, useContext, useTransition, type ReactNode } from 'react'
import { useDashboardRefresh } from './dashboard-refresh'

const StatusUrl = createContext<string | null>(null)
const requests = new Map<string, Promise<unknown>>()
let renewing = false

export function DashboardStatusProvider({ url, children }: { url: string; children: ReactNode }) {
  return <StatusUrl.Provider value={url}>{children}</StatusUrl.Provider>
}

export function useDashboardStatus() {
  const url = useContext(StatusUrl)
  const refresh = useDashboardRefresh()
  const [, startTransition] = useTransition()
  return useCallback(async <T,>(scope: 'background' | 'variation' | 'bulk' | 'scan' | 'studio' | 'menu', signal?: AbortSignal, ids?: number[]): Promise<T> => {
    if (!url) throw new Error('Dashboard status URL is missing')
    const target = `${url}&scope=${scope}${ids ? `&ids=${encodeURIComponent(ids.join(','))}` : ''}`
    if (!signal) {
      const running = requests.get(target)
      if (running) return running as Promise<T>
    }
    const lookup = async () => {
      const response = await fetch(target, { cache: 'no-store', signal: signal ?? AbortSignal.timeout(10_000) })
      if (response.status === 403 && !renewing) {
        renewing = true
        startTransition(refresh)
        setTimeout(() => { renewing = false }, 10_000)
      }
      if (!response.ok) throw new Error(`Status lookup failed: ${response.status}`)
      return response.json() as Promise<T>
    }
    if (signal) return lookup()
    const work = lookup().finally(() => requests.delete(target))
    requests.set(target, work)
    return work
  }, [url, refresh])
}
