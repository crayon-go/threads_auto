import Link from 'next/link'
import { AlertTriangle, Info, ScrollText, XCircle } from 'lucide-react'
import { Badge, Card, EmptyState, PageHeader, Stat } from '@/components/ui'
import { recentLogs, type ActivityLogRow, type LogLevel } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { formatSeoul, timeAgo } from '@/lib/time'

export const dynamic = 'force-dynamic'

/**
 * 활동 로그.
 *
 * 이 화면이 필요한 이유: 자동화는 사람이 안 보는 동안 돌아간다. 실패는 대부분 조용히
 * 일어나고(토큰 만료, 쿼터 초과, 이미지 필터 차단), 대시보드의 다른 화면은 "결과" 만
 * 보여 주므로 왜 안 올라갔는지 알 수 없다. 여기가 그 유일한 답이다.
 *
 * 설계 결정
 * - **오류만 보기가 기본 동선.** 정상 로그가 훨씬 많아서 섞여 있으면 오류를 못 찾는다
 *   → 상단에 레벨 필터를 두고, 오류가 있으면 개수를 배지로 강조한다.
 * - 상세 정보는 접어서 보여 주되, 인증 정보는 저장·조회 단계에서 가린다.
 */

const LEVEL_META: Record<LogLevel, { label: string; tone: 'neutral' | 'warn' | 'danger'; icon: typeof Info }> = {
  info: { label: '정보', tone: 'neutral', icon: Info },
  warn: { label: '경고', tone: 'warn', icon: AlertTriangle },
  error: { label: '오류', tone: 'danger', icon: XCircle },
}

const LIMIT = 200

function isLevel(v: string | undefined): v is LogLevel {
  return v === 'info' || v === 'warn' || v === 'error'
}

/** 레벨별 건수. 최근 7일만 센다 — 전체 누적 건수는 지금 상태를 판단하는 데 도움이 안 된다. */
function weekCounts(): Record<LogLevel, number> {
  const rows = getDb()
    .prepare(
      `SELECT level, COUNT(*) AS n FROM activity_log
        WHERE julianday(at) >= julianday('now','-7 days')
          AND julianday(at) <= julianday('now') GROUP BY level`,
    )
    .all() as { level: LogLevel; n: number }[]
  const out: Record<LogLevel, number> = { info: 0, warn: 0, error: 0 }
  for (const r of rows) out[r.level] = r.n
  return out
}

/** JSON 을 사람이 읽을 수 있게 들여쓴다. 파싱이 안 되면(문자열로 저장된 경우) 원문 그대로. */
function prettyDetail(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

export default async function LogsPage({
  searchParams,
}: {
  searchParams: Promise<{ level?: string }>
}) {
  const params = await searchParams
  const level = isLevel(params.level) ? params.level : undefined
  const logs = recentLogs(LIMIT, level)
  const counts = weekCounts()

  const filters: { key: string; label: string; href: string }[] = [
    { key: 'all', label: '전체', href: '/logs' },
    { key: 'error', label: '오류만', href: '/logs?level=error' },
    { key: 'warn', label: '경고만', href: '/logs?level=warn' },
    { key: 'info', label: '정보만', href: '/logs?level=info' },
  ]
  const activeKey = level ?? 'all'

  return (
    <>
      <PageHeader
        title="활동 로그"
        description="자동화가 무엇을 했고 어디서 실패했는지 확인합니다."
      />

      <div className="flex flex-col gap-3">
        <section className="grid grid-cols-3 gap-2">
          <Stat label="최근 7일 오류" value={counts.error} tone={counts.error > 0 ? 'danger' : 'default'} />
          <Stat label="최근 7일 경고" value={counts.warn} tone={counts.warn > 0 ? 'warn' : 'default'} />
          <Stat label="최근 7일 정보" value={counts.info} />
        </section>

        <nav aria-label="레벨 필터" className="flex flex-wrap gap-1.5">
          {filters.map((f) => {
            const active = activeKey === f.key
            return (
              <Link
                key={f.key}
                href={f.href}
                aria-current={active ? 'true' : undefined}
                className={`inline-flex min-h-[44px] cursor-pointer items-center rounded-[var(--radius-md)] border px-2.5 text-xs font-semibold transition-colors duration-[180ms] md:min-h-[32px] ${
                  active
                    ? 'border-primary bg-muted text-primary'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                {f.label}
              </Link>
            )
          })}
        </nav>

        <p className="text-xs text-muted-foreground">위 집계는 최근 7일 기준이며, 아래 목록은 선택한 레벨의 최신 {LIMIT}건입니다.</p>

        {logs.length === 0 ? (
          <Card>
            <EmptyState
              icon={ScrollText}
              title={level ? `${LEVEL_META[level].label} 로그가 없습니다` : '기록된 활동이 없습니다'}
              description={
                level
                  ? '다른 레벨을 선택해 보세요.'
                  : '스케줄러가 잡을 실행하거나 API를 호출하면 여기에 쌓입니다.'
              }
            />
          </Card>
        ) : (
          <Card as="section">
            <ul className="flex flex-col">
              {logs.map((row) => (
                <LogItem key={row.id} row={row} />
              ))}
            </ul>
            {logs.length === LIMIT ? (
              <p className="mt-2 text-xs text-muted-foreground">
                최근 {LIMIT}건만 표시합니다. 더 오래된 기록은 data/app.db 의 activity_log 테이블에
                남아 있습니다.
              </p>
            ) : null}
          </Card>
        )}
      </div>
    </>
  )
}

function LogItem({ row }: { row: ActivityLogRow }) {
  const meta = LEVEL_META[row.level] ?? LEVEL_META.info
  const Icon = meta.icon

  return (
    <li className="border-b border-border py-2 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={meta.tone} icon={Icon}>
          {meta.label}
        </Badge>
        <span className="font-mono text-xs text-muted-foreground">{row.category}</span>
        <span
          className="tnum ml-auto font-mono text-xs text-muted-foreground"
          title={formatSeoul(row.at)}
        >
          {timeAgo(row.at)}
        </span>
      </div>
      <p className="mt-1 text-[15px]">{row.message}</p>
      {row.detail_json ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-muted-foreground select-none hover:text-foreground">
            상세 보기
          </summary>
          <pre className="mt-1 max-h-64 overflow-auto rounded-[var(--radius-md)] bg-muted p-2 font-mono text-[13px] whitespace-pre-wrap">
            {prettyDetail(row.detail_json)}
          </pre>
        </details>
      ) : null}
    </li>
  )
}
