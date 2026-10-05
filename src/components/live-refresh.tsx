'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

/**
 * 서버가 뒤에서 게시·초안을 처리하는 동안 화면을 몇 초마다 다시 그린다. 일이 없으면 아무것도 하지 않는다.
 * 다시 그려도 입력 중인 글(클라이언트 상태)은 그대로다.
 */
export function LiveRefresh({ active, intervalMs = 3000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter()
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => router.refresh(), intervalMs)
    return () => clearInterval(timer)
  }, [active, intervalMs, router])
  return null
}
