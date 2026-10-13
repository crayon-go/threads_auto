'use client'

import { useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { RefreshCw } from 'lucide-react'
import { Alert, Card, LinkButton } from '@/components/ui'
import { Button } from '@/components/button'

/** Keep navigation available when an individual page cannot be loaded. */
export default function PageError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter()
  const [pending, start] = useTransition()

  return (
    <Card>
      <Alert tone="warn" title="화면을 불러오지 못했습니다">
        일시적인 조회 오류일 수 있습니다. 잠시 후 다시 불러오거나 다른 메뉴로 이동하세요.
      </Alert>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button icon={RefreshCw} loading={pending} onClick={() => start(() => { router.refresh(); reset() })}>
          다시 불러오기
        </Button>
        <LinkButton href="/logs">활동 로그</LinkButton>
      </div>
    </Card>
  )
}
