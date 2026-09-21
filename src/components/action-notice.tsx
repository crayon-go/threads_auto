'use client'

import { createContext, useContext, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { Alert } from './ui'
import { Button } from './button'

export type ActionNotice = { ok: boolean; message: string; postId?: number; href?: string }
export const ACTION_NETWORK_ERROR = '서버 응답을 확인하지 못했습니다. 작업이 처리됐을 수 있으니 목록과 Threads 기록을 먼저 확인하고, 바로 다시 제출하거나 게시하지 마세요.'

const NoticeContext = createContext<{
  notice: ActionNotice | null
  notify: (notice: ActionNotice) => void
  dismiss: () => void
} | null>(null)

export function ActionNoticeProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<ActionNotice | null>(null)
  return (
    <NoticeContext.Provider value={{ notice, notify: setNotice, dismiss: () => setNotice(null) }}>
      {children}
    </NoticeContext.Provider>
  )
}

export function useActionNotice() {
  const context = useContext(NoticeContext)
  if (!context) throw new Error('ActionNoticeProvider is required')
  return context
}

export function ActionNoticeBanner() {
  const { notice, dismiss } = useActionNotice()
  if (!notice) return null
  const href = notice.href ?? (notice.postId ? `/posts?post=${notice.postId}#post-${notice.postId}` : undefined)
  return (
    <div className="mb-3" aria-live="polite" aria-atomic="true">
      <Alert tone={notice.ok ? 'success' : 'danger'}>
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{notice.message}</p>
          {href ? <Link href={href} className="text-primary underline">{notice.postId ? `게시물 #${notice.postId} 확인` : '목록 확인'}</Link> : null}
          <Button size="sm" variant="ghost" onClick={dismiss} aria-label="작업 결과 닫기">닫기</Button>
        </div>
      </Alert>
    </div>
  )
}
