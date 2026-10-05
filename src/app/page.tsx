import { Suspense } from 'react'
import Link from 'next/link'
import {
  Activity,
  AlertTriangle,
  Ban,
  BarChart3,
  CalendarClock,
  Inbox,
  KeyRound,
  MessageCircle,
  MessageSquareReply,
  Settings as SettingsIcon,
} from 'lucide-react'
import {
  Alert,
  Card,
  CardTitle,
  EmptyState,
  LinkButton,
  PageHeader,
  Stat,
  StatusBadge,
} from '@/components/ui'
import { QuotaCard } from '@/components/quota-card'
import { countByStatus, getPendingCount, todaysSchedule } from '@/lib/services/queue'
import { tokenStatus } from '@/lib/services/token-status'
import { getSettings } from '@/lib/settings'
import { getPersona } from '@/lib/services/persona'
import { recentLogs } from '@/lib/activity-log'
import { integrationReadiness, isMockMode } from '@/lib/env'
import { formatSeoul, parseDbTime, seoulDateKey, seoulToUtc, timeAgo, toIso } from '@/lib/time'
import { getDb } from '@/lib/db'
import { POST_TYPE_LABEL } from '@/lib/status'
import { apiBlockedAt, apiPause } from '@/lib/api-block'
import { ACCESS_BLOCKED_INFO } from '@/lib/services/threads-error'

export const dynamic = 'force-dynamic'

export default function HomePage() {
  const settings = getSettings()
  const token = tokenStatus(settings)
  const persona = getPersona()
  const counts = countByStatus()
  const pendingPosts = getPendingCount('post')
  const pendingReplies = getPendingCount('reply')
  const ready = integrationReadiness()
  const blockedAt = isMockMode() ? null : apiBlockedAt()
  const pause = isMockMode() ? null : apiPause()

  const dayKey = seoulDateKey()
  const dayStart = toIso(seoulToUtc(dayKey, 0, 0))
  const dayEnd = toIso(seoulToUtc(dayKey, 24, 0))
  const schedule = todaysSchedule(dayStart, dayEnd)

  const followers = getDb()
    .prepare(
      'SELECT followers_count, taken_at FROM metrics_snapshots ORDER BY taken_at DESC LIMIT 1',
    )
    .get() as { followers_count: number | null; taken_at: string } | undefined

  const logs = recentLogs(8)
  const publishedToday = schedule.filter((p) => {
    const at = parseDbTime(p.published_at)?.getTime()
    return p.status === 'published' && at !== undefined && at >= Date.parse(dayStart) && at < Date.parse(dayEnd)
  }).length

  const setupNeeded = [
    !token.hasToken && 'Threads 액세스 토큰',
    !ready.metaApp && 'Meta 앱 정보',
    !ready.anthropic && 'Claude 키 (Bedrock 또는 Anthropic)',
    !ready.r2 && 'Cloudflare R2 자격증명',
  ].filter(Boolean) as string[]

  return (
    <>
      <PageHeader
        title="홈"
        description={`페르소나 ${persona.name} · ${settings.auto_publish ? '자동 게시 모드' : '승인 모드'}`}
        action={
          <LinkButton href="/settings" icon={SettingsIcon}>
            설정
          </LinkButton>
        }
      />

      <div className="flex flex-col gap-3">
        {blockedAt ? (
          <Alert tone="danger" icon={Ban} title="Meta 가 API 접근을 차단했습니다">
            <p>{ACCESS_BLOCKED_INFO.summary}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {timeAgo(blockedAt)}부터 관측됨 · 자동 요청을 중단했습니다. Meta 쪽 문제를 해결한 뒤
              설정의 &lsquo;계정 정보 새로고침&rsquo;으로 연결과 권한을 다시 확인하세요.
            </p>
            <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-4 text-xs">
              {ACCESS_BLOCKED_INFO.actions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ol>
          </Alert>
        ) : null}

        {pause && (!blockedAt || pause.reason !== 'access') ? (
          <Alert tone="warn" title="API 요청 중단 상태">{pause.message}</Alert>
        ) : null}

        {token.severity === 'critical' || token.severity === 'warn' ? (
          <Alert
            tone={token.severity === 'critical' ? 'danger' : 'warn'}
            icon={token.severity === 'critical' ? AlertTriangle : KeyRound}
            title="토큰 확인 필요"
          >
            <p>{token.message}</p>
            <Link href="/settings" className="mt-1 inline-block underline">
              설정에서 토큰 관리
            </Link>
          </Alert>
        ) : null}

        {setupNeeded.length > 0 ? (
          <Alert tone="info" icon={SettingsIcon} title="초기 설정이 남아 있습니다">
            <p>{setupNeeded.join(' · ')} 이(가) 아직 준비되지 않았습니다.</p>
            <p className="mt-1 text-xs text-muted-foreground">
              <code className="font-mono">docs/SETUP_META.md</code> 와{' '}
              <code className="font-mono">docs/SETUP_R2.md</code> 를 따라 진행하세요.
            </p>
          </Alert>
        ) : null}

        <section className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Stat
            label="오늘 게시"
            value={publishedToday}
            sub={`허용 시간대 ${settings.active_hours_start}시–${settings.active_hours_end}시`}
          />
          <Stat
            label="승인 대기"
            value={counts.pending}
            tone={counts.pending > 0 ? 'warn' : 'default'}
            sub={counts.pending > 0 ? `게시물 ${pendingPosts} · 답글 ${pendingReplies}` : '대기 중인 글 없음'}
          />
          <Stat
            label="팔로워"
            value={followers?.followers_count ?? '—'}
            sub={followers ? `${timeAgo(followers.taken_at)} 수집` : '아직 수집된 지표 없음'}
          />
          <Stat
            label="실패"
            value={counts.failed}
            tone={counts.failed > 0 ? 'danger' : 'default'}
            sub={counts.failed > 0 ? '게시물 화면에서 원인 확인' : '오류 없음'}
          />
        </section>

        <div className="grid gap-3 lg:grid-cols-[1.4fr_1fr]">
          <Card as="section">
            <CardTitle
              icon={CalendarClock}
              action={
                <Link href="/queue" className="text-xs text-primary underline">
                  메시지 승인 큐
                </Link>
              }
            >
              오늘 예약 타임라인
            </CardTitle>
            {schedule.length === 0 ? (
              <EmptyState
                icon={CalendarClock}
                title="오늘 예약된 게시가 없습니다"
                description="매일 00:05에 스케줄러가 그날의 게시 개수와 시각을 정합니다. 스케줄러가 정지 상태면 예약이 만들어지지 않습니다."
              />
            ) : (
              <ol className="flex flex-col">
                {schedule.map((p) => (
                  <li
                    key={p.id}
                    className="flex items-center gap-2.5 border-b border-border py-2 last:border-b-0"
                  >
                    <span className="tnum w-12 shrink-0 font-mono text-xs text-muted-foreground">
                      {formatSeoul(p.published_at ?? p.scheduled_at).split(' ').pop()}
                    </span>
                    <StatusBadge status={p.status} />
                    <span className="min-w-0 flex-1 truncate text-[15px]">
                      {p.text ? (
                        p.text.replace(/\n/g, ' ')
                      ) : (
                        <span className="text-muted-foreground">
                          아직 생성 전 슬롯 ({POST_TYPE_LABEL[p.type]})
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </Card>

          <Card as="section">
            <CardTitle icon={Activity}>최근 활동</CardTitle>
            {logs.length === 0 ? (
              <EmptyState
                icon={Activity}
                title="기록된 활동이 없습니다"
                description="게시·수집·오류가 발생하면 여기에 남습니다."
              />
            ) : (
              <ul className="flex flex-col">
                {logs.map((l) => (
                  <li
                    key={l.id}
                    className="flex items-start gap-2 border-b border-border py-1.5 last:border-b-0"
                  >
                    <span
                      className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{
                        background:
                          l.level === 'error'
                            ? 'var(--c-destructive)'
                            : l.level === 'warn'
                              ? 'var(--status-pending)'
                              : 'var(--status-published)',
                      }}
                      aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs">
                        <span className="font-mono text-muted-foreground">{l.category}</span>{' '}
                        {l.message}
                      </p>
                    </div>
                    <span className="shrink-0 text-[13px] text-muted-foreground">
                      {timeAgo(l.at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <Suspense fallback={null}>
          <QuotaCard />
        </Suspense>

        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <NavCard
            href="/queue"
            icon={Inbox}
            title="메시지 승인 큐"
            description={pendingPosts > 0 ? `${pendingPosts}건 대기 중` : '대기 중인 글 없음'}
          />
          <NavCard
            href="/reply-queue"
            icon={MessageSquareReply}
            title="답글 승인 큐"
            description={pendingReplies > 0 ? `${pendingReplies}건 대기 중` : '대기 중인 답글 없음'}
          />
          <NavCard
            href="/replies"
            icon={MessageCircle}
            title="댓글 관리"
            description="내 글에 달린 댓글을 글별로 보고 답글을 챙깁니다"
          />
          <NavCard
            href="/analytics"
            icon={BarChart3}
            title="분석"
            description="팔로워·조회수 추이와 게시물 성과"
          />
        </div>
      </div>
    </>
  )
}

function NavCard({
  href,
  icon: Icon,
  title,
  description,
}: {
  href: string
  icon: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean; className?: string }>
  title: string
  description: string
}) {
  return (
    <Link href={href} className="block">
      <Card className="cursor-pointer transition-shadow duration-[180ms] hover:shadow-[var(--shadow-md)]">
        <div className="flex items-center gap-2.5">
          <Icon size={18} aria-hidden className="text-primary" />
          <div className="min-w-0">
            <p className="text-[15px] font-semibold">{title}</p>
            <p className="truncate text-xs text-muted-foreground">{description}</p>
          </div>
        </div>
      </Card>
    </Link>
  )
}
