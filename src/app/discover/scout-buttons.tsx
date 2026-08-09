'use client'

import { useState, useTransition } from 'react'
import { Search, ShieldQuestion } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { checkApproval, scoutNow, type ActionResult } from './actions'

/**
 * 심사 상태 확인 / 지금 발굴.
 *
 * 두 버튼을 한 컴포넌트에 둔 이유: 결과 메시지를 한 자리에서 보여 줘야 하고,
 * "심사 확인 → 승인됐으면 발굴" 이 사실상 하나의 흐름이다.
 * 발굴은 키워드 수 × 수십 초라 로딩 표시를 분리한다.
 */
export function ScoutButtons({
  canCallApi,
  approved,
  hasKeywords,
}: {
  canCallApi: boolean
  approved: boolean
  hasKeywords: boolean
}) {
  const [checking, startCheck] = useTransition()
  const [scouting, startScout] = useTransition()
  const [result, setResult] = useState<ActionResult | null>(null)

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex gap-1.5">
        <Button
          icon={ShieldQuestion}
          loading={checking}
          disabled={!canCallApi || scouting}
          title={
            canCallApi
              ? '검색을 한 번 호출해 심사 승인 여부를 판정합니다 (App Review 제출 요건도 함께 채웁니다)'
              : '토큰을 먼저 등록하세요'
          }
          onClick={() => startCheck(async () => setResult(await checkApproval()))}
        >
          심사 상태 확인
        </Button>
        <Button
          variant="primary"
          icon={Search}
          loading={scouting}
          disabled={!canCallApi || !approved || !hasKeywords || checking}
          title={
            !canCallApi
              ? '토큰을 먼저 등록하세요'
              : !approved
                ? '앱 심사 승인 후에 동작합니다'
                : !hasKeywords
                  ? '설정에서 키워드를 먼저 등록하세요'
                  : '지금 키워드로 후보를 발굴합니다'
          }
          onClick={() => startScout(async () => setResult(await scoutNow()))}
        >
          지금 발굴
        </Button>
      </div>

      {scouting ? (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          키워드로 후보를 찾아 소통 가치를 평가하는 중입니다.
        </p>
      ) : result ? (
        <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert>
      ) : null}
    </div>
  )
}
