'use client'

import { useState, useTransition } from 'react'
import { RefreshCw } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { collectNow, type ActionResult } from './actions'

/**
 * 지금 수집.
 *
 * 게시물 수만큼 API 호출이 나가서 수십 초 걸릴 수 있다 → 진행 문구를 aria-live 로 알린다.
 */
export function CollectButton({ canCallApi }: { canCallApi: boolean }) {
  const [pending, start] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Button
        variant="primary"
        icon={RefreshCw}
        loading={pending}
        disabled={!canCallApi}
        title={
          canCallApi
            ? '계정과 최근 게시물의 지표를 지금 수집합니다'
            : '토큰을 먼저 등록하세요'
        }
        onClick={() => start(async () => {
          try { setResult(await collectNow()) }
          catch { setResult({ ok: false, message: '수집 결과를 확인하지 못했습니다. 마지막 수집 시각과 활동 로그를 확인하고 바로 반복 호출하지 마세요.' }) }
        })}
      >
        지금 수집
      </Button>

      {pending ? (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          인사이트를 불러오는 중입니다. 게시물이 많으면 1분 이상 걸립니다.
        </p>
      ) : result ? (
        <Alert tone={result.ok ? 'success' : 'danger'}>
          <span className="block">{result.message}</span>
          {result.actions?.length ? (
            // 원문 오류만 보면 무엇을 해야 할지 알 수 없는 경우 — 할 일을 그대로 적는다
            <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-4 text-left">
              {result.actions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ol>
          ) : null}
        </Alert>
      ) : null}
    </div>
  )
}
