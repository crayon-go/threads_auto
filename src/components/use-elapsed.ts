'use client'

import { useEffect, useState } from 'react'

/**
 * 시작한 뒤 흐른 초. `running` 이 false 가 되면 0 으로 되돌린다.
 *
 * 글 생성·재생성은 30~60초 걸린다. 스피너만 돌면 멈춘 것과 구분되지 않아 사용자가
 * 새로고침하거나 버튼을 다시 누른다 — 숫자가 올라가는 것이 "살아 있다" 는 유일한 신호다.
 */
export function useElapsed(running: boolean): number {
  const [sec, setSec] = useState(0)

  useEffect(() => {
    setSec(0)
    if (!running) return
    const started = Date.now()
    const id = setInterval(() => setSec(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(id)
  }, [running])

  return sec
}
