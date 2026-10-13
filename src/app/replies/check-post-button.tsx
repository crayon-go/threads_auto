'use client'

import { useTransition } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/button'
import { ACTION_NETWORK_ERROR, useActionNotice } from '@/components/action-notice'
import { checkPostAction } from './actions'
import { REPLY_LOOKBACK_DAYS } from '@/lib/reply-window'

/**
 * 글 하나의 댓글만 가져온다. 기본 수집 기간보다 오래된 글도 이 버튼으로 가져온다.
 * Threads API 를 부르지만 초안은 만들지 않는다 (비용 없음).
 */
export function CheckPostButton({ postId, canCallApi, never }: { postId: number; canCallApi: boolean; never: boolean }) {
  const { notify } = useActionNotice()
  const [pending, start] = useTransition()
  return (
    <Button
      size="sm"
      variant="ghost"
      icon={RefreshCw}
      loading={pending}
      disabled={!canCallApi || pending}
      title={canCallApi ? `게시한 지 ${REPLY_LOOKBACK_DAYS}일이 지나 '지금 확인' 이 보지 않는 글입니다. 이 글의 댓글만 가져옵니다` : '토큰을 먼저 등록하세요'}
      onClick={() => start(async () => {
        try { notify(await checkPostAction(postId)) } catch { notify({ ok: false, message: ACTION_NETWORK_ERROR }) }
      })}
    >
      {never ? '이 글 댓글 확인' : '이 글 다시 확인'}
    </Button>
  )
}
