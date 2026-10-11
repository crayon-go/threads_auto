'use client'

import { useEffect, useRef } from 'react'

/** Wait for each lookup to settle before scheduling another; suspend hidden tabs. */
export function useStatusPoll(enabled: boolean, intervalMs: number, poll: () => Promise<void>, immediate = true) {
  const latest = useRef(poll)
  useEffect(() => { latest.current = poll }, [poll])
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (disposed || busy) return
      if (timer) clearTimeout(timer)
      if (document.visibilityState === 'hidden') return
      busy = true
      try { await latest.current() } catch { /* Retry transient lookup errors on the next tick. */ }
      finally {
        busy = false
        if (!disposed) timer = setTimeout(tick, intervalMs)
      }
    }
    const visible = () => { if (document.visibilityState !== 'hidden') void tick() }
    if (immediate) void tick()
    else timer = setTimeout(tick, intervalMs)
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [enabled, intervalMs, immediate])
}
