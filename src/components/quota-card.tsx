import { Gauge } from 'lucide-react'
import { Card, CardTitle } from '@/components/ui'
import { getPublishingLimit } from '@/lib/clients/threads'
import { hasToken } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { apiPause } from '@/lib/api-block'

/**
 * 24시간 이동 윈도우 쿼터. 실패해도 홈 화면을 죽이지 않도록 여기서 삼킨다.
 * (Server Component 라 페이지 렌더 중에 호출된다 — 토큰이 없으면 아예 호출하지 않는다.)
 */
export async function QuotaCard() {
  if (!hasToken() && !isMockMode()) return null
  // 차단 중에는 홈을 열 때마다 실패할 호출이 하나 나가고, 아래 폴백 문구가 토큰을 의심하게
  // 만든다. 차단 안내는 이 위의 배너가 이미 하고 있으므로 카드를 숨긴다.
  if (apiPause('publish')) return null

  let limit
  try {
    limit = await getPublishingLimit()
  } catch {
    return (
      <Card as="section">
        <CardTitle icon={Gauge}>API 쿼터</CardTitle>
        <p className="text-xs text-muted-foreground">
          쿼터를 조회하지 못했습니다. {apiPause('publish')?.message ?? '잠시 후 다시 확인하세요.'}
        </p>
      </Card>
    )
  }

  return (
    <Card as="section">
      <CardTitle icon={Gauge}>API 쿼터 (최근 24시간)</CardTitle>
      <div className="flex flex-col gap-2.5">
        <QuotaBar label="게시" used={limit.quotaUsage} total={limit.quotaTotal} />
        <QuotaBar label="답글" used={limit.replyUsage} total={limit.replyTotal} />
      </div>
    </Card>
  )
}

function QuotaBar({ label, used, total }: { label: string; used: number; total: number }) {
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0
  const color =
    pct >= 90 ? 'var(--c-destructive)' : pct >= 70 ? 'var(--status-pending)' : 'var(--status-published)'
  return (
    <div>
      <div className="flex items-baseline justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="tnum font-mono">
          {used} / {total}
        </span>
      </div>
      <div
        className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={used}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-label={`${label} 쿼터 ${used} / ${total}`}
      >
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  )
}
