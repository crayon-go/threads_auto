'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

/** 진행 현황을 일정 간격으로 새로 읽는다. 탭이 안 보일 때는 쉬고, 다시 보이면 바로 읽는다 */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter()
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') router.refresh() }
    const timer = setInterval(tick, seconds * 1000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick) }
  }, [seconds, router])
  return null
}
