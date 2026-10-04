import { Bot, OctagonAlert } from 'lucide-react'
import type { ReactNode } from 'react'

/**
 * 주의·본문 없음 표시. 다른 배지(미확인·답변 완료)보다 눈에 띄도록 색을 채운다 —
 * 하트도 답글도 하지 않는 댓글이라 훑어볼 때 먼저 걸러져야 한다.
 */
export function ThreadFlag({ kind, children }: { kind: 'caution' | 'blank'; children?: ReactNode }) {
  const Icon = kind === 'caution' ? OctagonAlert : Bot
  return (
    <span className={`thread-flag thread-flag-${kind} inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full px-2 text-xs font-bold`}>
      <Icon size={12} aria-hidden />
      {children ?? (kind === 'caution' ? '주의' : '본문 없음 · 봇 의심')}
    </span>
  )
}
