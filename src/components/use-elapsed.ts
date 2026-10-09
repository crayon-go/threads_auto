'use client'

import { useEffect, useState } from 'react'

/**
 * 시작한 뒤 흐른 초. `running` 이 false 가 되면 0 으로 되돌린다.
 *
 * 글 생성·재생성은 30~60초 걸린다. 스피너만 돌면 멈춘 것과 구분되지 않아 사용자가
 * 새로고침하거나 버튼을 다시 누른다 — 숫자가 올라가는 것이 "살아 있다" 는 유일한 신호다.
 */
export function useElapsed(running: boolean, since?: string | null): number {
  const [sec, setSec] = useState(0)

  useEffect(() => {
    // since: 서버가 기록한 시작 시각 — 새로고침해도 처음부터 다시 세지 않는다
    const parsed = since ? Date.parse(since) : NaN
    const started = Number.isFinite(parsed) ? parsed : Date.now()
    const tick = () => setSec(Math.max(0, Math.round((Date.now() - started) / 1000)))
    if (!running) { setSec(0); return }
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [running, since])

  return sec
}
