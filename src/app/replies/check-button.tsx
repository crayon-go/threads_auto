'use client'

import { useState, useTransition } from 'react'
import { RefreshCw } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { checkNow, type ActionResult } from './actions'

/**
 * '지금 확인' 버튼.
 *
 * 수집 기간 안의 게시물 수만큼 API 를 호출하므로 수십 초 걸린다 — 결과 알림을 헤더 아래에
 * 띄우려면 상태를 들고 있어야 해서 별도 클라이언트 컴포넌트로 뺐다.
 */
export function CheckButton({ canCallApi }: { canCallApi: boolean }) {
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Button
        icon={RefreshCw}
        loading={pending}
        disabled={!canCallApi}
        title={canCallApi ? '주기를 기다리지 않고 지금 답글을 가져옵니다' : '토큰을 먼저 등록하세요'}
        onClick={() => startTransition(async () => {
          try { setResult(await checkNow()) }
          catch { setResult({ ok: false, message: '수집 응답을 확인하지 못했습니다. 저장된 수집 상태를 확인하고 바로 반복 호출하지 마세요.' }) }
        })}
      >
        지금 확인
      </Button>
      {pending ? (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          최근 게시물의 답글을 가져오는 중입니다.
        </p>
      ) : result ? (
        <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
      ) : null}
    </div>
  )
}
