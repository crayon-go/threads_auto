import { CheckCircle2, ChevronRight, Clock, Image as ImageIcon, KeyRound, MessageSquare, Send, Timer, XCircle, type LucideIcon } from 'lucide-react'
import { Badge, Card } from '@/components/ui'
import type { JobStatus } from '@/lib/scheduler'
import type { JobGroup } from '@/lib/scheduler/jobs'
import { formatSeoul } from '@/lib/time'

/** 역할별 묶음. flow 인 묶음은 번호와 화살표로 순서를 보여 준다. */
const JOB_GROUPS: { key: JobGroup; title: string; summary: string; icon: LucideIcon; color: string; flow?: boolean }[] = [
  { key: 'posting', title: '글 게시', summary: '계획 → 작성 → 게시', icon: Send, color: 'var(--chart-1)', flow: true },
  { key: 'media', title: '사진 준비', summary: '등록 → 검사 → 변형', icon: ImageIcon, color: 'var(--chart-2)', flow: true },
  { key: 'engagement', title: '댓글·성과', summary: '반응 모으기', icon: MessageSquare, color: 'var(--chart-4)' },
  { key: 'account', title: '계정', summary: '연결 유지', icon: KeyRound, color: 'var(--chart-3)' },
]

/** 스케줄러가 돌리는 자동 작업과 다음 실행 시각 */
const NEEDS_LABEL = { posts: '게시글 자동화', replies: '댓글 자동화', any: '자동화', screen: '사진 자동 검사' } as const

export function JobsCard({ jobs, schedulerOn, replyIntervalMin }: { jobs: JobStatus[]; schedulerOn: boolean; replyIntervalMin: number }) {
  const settings = { reply_check_interval_min: replyIntervalMin }
  const running = jobs.filter((j) => j.nextRun)
  const next = running.slice().sort((a, b) => Date.parse(a.nextRun!) - Date.parse(b.nextRun!))[0]
  // 자주 볼 일이 없어 접어 둔다 — 꺼졌는지와 다음 작업만 한 줄로 (2026-11-12)
  return (
        <Card as="section">
          <details className="group">
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-[15px] [&::-webkit-details-marker]:hidden">
            <ChevronRight size={16} aria-hidden className="text-muted-foreground transition-transform group-open:rotate-90" />
            <Timer size={15} aria-hidden className="text-muted-foreground" />
            <span className="font-semibold">자동 작업</span>
            {schedulerOn ? <Badge tone="success" icon={CheckCircle2}>{running.length}개 실행 중</Badge> : <Badge tone="neutral" icon={XCircle}>꺼짐</Badge>}
            {next ? <span className="text-xs text-muted-foreground">다음 · {next.label} {formatSeoul(next.nextRun!)}</span> : null}
          </summary>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            {JOB_GROUPS.map((group) => {
              const items = jobs.filter((j) => j.group === group.key)
              if (items.length === 0) return null
              return (
                <section
                  key={group.key}
                  className={`rounded-[var(--radius-md)] border border-border p-3 ${group.flow ? 'lg:col-span-2' : ''}`}
                  style={{ borderLeft: `4px solid ${group.color}` }}
                >
                  <h3 className="mb-2 flex items-center gap-1.5 text-[15px] font-semibold">
                    <group.icon size={15} aria-hidden style={{ color: group.color }} />
                    {group.title}
                    <span className="text-xs font-normal text-muted-foreground">{group.summary}</span>
                  </h3>
                  <ol className={`grid gap-2 ${group.flow ? 'md:grid-cols-3' : items.length > 1 ? 'sm:grid-cols-2' : ''}`}>
                    {items.map((job, i) => (
                      <li key={job.name} className="relative flex flex-col gap-1 rounded-[var(--radius-md)] bg-muted p-2.5">
                        <span className="flex items-center gap-1.5 text-[15px] font-medium">
                          {group.flow ? (
                            <span className="tnum inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white" style={{ background: group.color }}>
                              {i + 1}
                            </span>
                          ) : null}
                          {job.label}
                        </span>
                        <span className="text-[13px] text-muted-foreground">{job.description}</span>
                        <span className="tnum mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 pt-1 text-xs text-muted-foreground">
                          <span>{job.name === 'reply-monitor' ? `${settings.reply_check_interval_min}분마다` : job.every}</span>
                          {job.nextRun ? (
                            <Badge tone="info" icon={Clock}>다음 {formatSeoul(job.nextRun)}</Badge>
                          ) : (
                            <Badge tone="neutral" icon={XCircle}>{job.enabled ? '정지' : `${NEEDS_LABEL[job.needs]} 꺼짐`}</Badge>
                          )}
                        </span>
                        {group.flow && i < items.length - 1 ? (
                          <ChevronRight size={18} aria-hidden className="absolute top-1/2 -right-[17px] z-10 hidden -translate-y-1/2 text-muted-foreground md:block" />
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </section>
              )
            })}
          </div>
          </details>
        </Card>
  )
}
