import { NextResponse } from 'next/server'
import { verifyMediaSignature } from '@/lib/clients/media-host'
import { dashboardStatus } from '@/lib/services/dashboard-status'

export const dynamic = 'force-dynamic'

/** Signed, read-only status lookups do not enter the client's Server Action queue. */
export async function GET(req: Request) {
  const url = new URL(req.url)
  const reason = verifyMediaSignature('dashboard-status', Number(url.searchParams.get('e')),
    url.searchParams.get('s') ?? '', Math.floor(Date.now() / 1000))
  const headers = { 'Cache-Control': 'private, no-store' }
  if (reason) return NextResponse.json({ error: reason }, { status: 403, headers })
  switch (url.searchParams.get('scope')) {
    case 'menu': {
      const { menuWorkStatus } = await import('@/lib/services/menu-work-status')
      return NextResponse.json(menuWorkStatus(), { headers })
    }
    case 'background': return NextResponse.json(dashboardStatus(), { headers })
    case 'variation': {
      const { variationProgress } = await import('@/lib/services/variation-queue')
      return NextResponse.json(variationProgress(), { headers })
    }
    case 'bulk': {
      const { categorizeProgress, bulkScreenProgress, countPendingScreen } = await import('@/lib/services/media-screener')
      return NextResponse.json({ categorize: categorizeProgress(), screen: { ...bulkScreenProgress(), remaining: countPendingScreen() } }, { headers })
    }
    case 'scan': {
      const { scanProgress } = await import('@/lib/services/inbox-scan')
      return NextResponse.json(scanProgress(), { headers })
    }
    case 'studio': {
      const raw = url.searchParams.get('ids') ?? ''
      if (!/^\d+(,\d+){0,19}$/.test(raw) || raw.length > 340) {
        return NextResponse.json({ error: 'Invalid job IDs' }, { status: 400, headers })
      }
      const ids = raw.split(',').map(Number)
      if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        return NextResponse.json({ error: 'Invalid job IDs' }, { status: 400, headers })
      }
      try {
        const { studioSnapshots } = await import('@/lib/services/studio-snapshot')
        return NextResponse.json(studioSnapshots(ids), { headers })
      } catch {
        return NextResponse.json({ error: '생성 상태를 조회하지 못했습니다. 잠시 후 다시 확인하세요.' }, { status: 500, headers })
      }
    }
    default: return NextResponse.json({ error: 'Unknown status scope' }, { status: 400, headers })
  }
}
