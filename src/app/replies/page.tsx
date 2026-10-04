import Link from 'next/link'
import { ArrowUpRight, ChevronRight, MessageCircle } from 'lucide-react'
import { Alert, Card, EmptyState, LinkButton, PageHeader, Stat } from '@/components/ui'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { isMockMode } from '@/lib/env'
import { commentStats, likeEligible, listCommentGroups, replyDraftTargets, type CommentBucket, type CommentFilter, type CommentGroup, type CommentItem } from '@/lib/services/comment-threads'
import { listReplySyncForView } from '@/lib/services/reply-sync'
import { getSettings, hasToken } from '@/lib/settings'
import { STATUS_META } from '@/lib/status'
import { formatSeoul, timeAgo } from '@/lib/time'
import { BulkDraftButton } from './bulk-draft'
import { CheckButton } from './check-button'
import { ReplyCard } from './reply-card'
import { ThreadFlag } from './thread-flag'
import { ThreadBulkToggle, ThreadGroup } from './thread-group'
import { levelName, threadClass } from './thread-level'
import { SyncProgress } from './sync-progress'

export const dynamic = 'force-dynamic'

const FILTERS: { key: CommentFilter; label: string }[] = [
  { key: 'all', label: '전체' },
  { key: 'reply', label: '답글 대기' },
  { key: 'like', label: '하트 대기' },
  { key: 'caution', label: '주의' },
  { key: 'blank', label: '본문 없음' },
  { key: 'declined', label: '응답 거절' },
]

/** 전체 댓글 내역 — 칸의 합이 전체 댓글 수와 맞는다. 필터가 있는 칸은 누르면 그 댓글만 본다. */
const BUCKETS: { key: CommentBucket; label: string; filter?: CommentFilter; hint: string }[] = [
  { key: 'reply', label: '답글 대기', filter: 'reply', hint: '초안을 아직 만들지 않은 댓글' },
  { key: 'drafted', label: '초안 생성', hint: 'AI 답글 초안을 만든 댓글. 아직 게시 전이며 카드의 \'승인하고 게시\'를 눌러야 나갑니다' },
  { key: 'blank', label: '본문 없음', filter: 'blank', hint: 'Threads API 가 글을 주지 않은 댓글. 사진·스티커만 있거나 봇일 수 있어 하트도 답글도 하지 않습니다' },
  { key: 'follow_up', label: '대댓글', hint: '댓글이나 내 답글 밑에 달린 말. 하트만 누릅니다' },
  { key: 'caution', label: '주의', filter: 'caution', hint: '만남·연락처·신상 질문, 사진·정체 의심. 표시만 합니다' },
  { key: 'spam', label: '스팸·숨김', hint: '스팸으로 판정했거나 숨긴 댓글' },
  { key: 'responded', label: '답변 완료', hint: '답글을 단 댓글' },
  { key: 'declined', label: '응답 거절', filter: 'declined', hint: '답글 승인 큐에서 초안을 거절한 댓글. 답글은 달지 않고 하트만 챙깁니다' },
  { key: 'ignored', label: '응답 안 함', hint: '무시했거나 AI가 답할 필요 없다고 본 댓글' },
]

const hiddenOf = (r: CommentItem) =>
  r.hidden_at !== null || Boolean(r.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(r.hide_status))
/** 접힌 글 머리에 남은 일을 보여 준다. 0 인 항목은 빼고, 주의·본문 없음은 접혀 있어도 눈에 띄게 칠한다. */
function GroupSummary({ c }: { c: CommentGroup['counts'] }) {
  const text = [
    `댓글 ${c.total}개`,
    c.replyWaiting ? `답글 대기 ${c.replyWaiting}` : '',
    c.drafted ? `초안 생성 ${c.drafted}` : '',
    c.likeWaiting ? `하트 대기 ${c.likeWaiting}` : '',
    c.declined ? `응답 거절 ${c.declined}` : '',
  ].filter(Boolean).join(' · ')
  return (
    <>
      <span className="text-muted-foreground">{text}</span>
      {c.caution ? <ThreadFlag kind="caution">주의 {c.caution}</ThreadFlag> : null}
      {c.blank ? <ThreadFlag kind="blank">본문 없음 {c.blank}</ThreadFlag> : null}
    </>
  )
}

/** 할 일이 남은 글만 펼쳐 둔다. 다 챙긴 글은 접혀서 쌓인다. 사람이 접고 펼친 상태는 ThreadGroup 이 기억한다. */
const openByDefault = (g: CommentGroup) => g.counts.replyWaiting + g.counts.drafted + g.counts.likeWaiting > 0

const LEGEND: { label: string; className: string }[] = [
  { label: '내 글·내 답글', className: 'thread-mine' },
  { label: levelName(1), className: threadClass(1) },
  { label: levelName(2), className: threadClass(2) },
  { label: `${levelName(3)} 이하`, className: threadClass(3) },
  { label: '주의', className: 'thread-caution' },
  { label: '본문 없음', className: 'thread-blank' },
]

const timeLabelOf = (r: CommentItem) => r.timestamp ? `${timeAgo(r.timestamp)} 작성` : `${timeAgo(r.fetched_at)} 수집`

export default async function RepliesPage({ searchParams }: { searchParams: Promise<{ reply?: string | string[]; filter?: string | string[] }> }) {
  const query = await searchParams
  const replyId = typeof query.reply === 'string' && /^\d+$/.test(query.reply) && Number.isSafeInteger(Number(query.reply)) && Number(query.reply) > 0 ? Number(query.reply) : undefined
  const filter = FILTERS.find(f => f.key === query.filter)?.key ?? 'all'
  const groups = query.reply !== undefined && !replyId ? [] : listCommentGroups({ filter, replyId })
  const stats = commentStats()
  const syncProgress = listReplySyncForView()
  const settings = getSettings()
  const canCallApi = hasToken() || isMockMode()
  const claudeReady = isClaudeConfigured()
  const draftTargets = replyDraftTargets()

  const lastCheck = settings.last_reply_check_at
    ? `${timeAgo(settings.last_reply_check_at)} (${formatSeoul(settings.last_reply_check_at)})`
    : '아직 확인하지 않았습니다'

  return (
    <>
      <PageHeader
        title="댓글 관리"
        description="내 글에 달린 댓글을 글별로 모아 봅니다. 댓글에는 한 번만 답글을 달고, 대댓글에는 하트만 누릅니다. 만남·연락처·신상 질문과 사진·정체를 의심하는 댓글은 표시만 합니다."
        action={
          <div className="flex flex-wrap items-start justify-end gap-2">
            <BulkDraftButton scope="all" ids={draftTargets} claudeReady={claudeReady} label="AI 답글 초안 모두 만들기" />
            <CheckButton canCallApi={canCallApi} />
          </div>
        }
      />

      <div className="flex flex-col gap-3">
        {query.reply !== undefined ? (
          <Alert tone="info" title={replyId ? `댓글 #${replyId} 조회` : '올바른 댓글 ID가 아닙니다.'}>
            {groups.length ? '선택한 댓글과 원글을 확인하고 있습니다.' : '해당 댓글을 찾을 수 없습니다.'}
            <div className="mt-2"><LinkButton href="/replies">전체 댓글</LinkButton></div>
          </Alert>
        ) : null}
        {!canCallApi ? (
          <Alert tone="warn" title="토큰이 없어 댓글을 가져올 수 없습니다">
            설정 화면에서 Threads 액세스 토큰을 등록하세요. 자동 확인은 스케줄러가 실행 중일 때
            {settings.reply_check_interval_min}분 주기로 동작합니다.
          </Alert>
        ) : null}

        <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="답글 대기" value={stats.replyWaiting} tone={stats.replyWaiting > 0 ? 'warn' : 'default'} />
          <Stat label="초안 생성" value={stats.drafted} tone="accent" sub="승인 대기 · 아직 게시 전" />
          <Stat label="하트 대기" value={stats.likeWaiting} tone={stats.likeWaiting > 0 ? 'warn' : 'default'} />
          <Stat label="주의" value={stats.caution} tone={stats.caution > 0 ? 'danger' : 'default'} />
          <Stat label="답변 완료" value={stats.responded} />
          <Stat
            label="확인 주기"
            value={`${settings.reply_check_interval_min}분`}
            sub={`마지막 자동 확인 ${lastCheck}`}
          />
        </div>

        {stats.total > 0 ? (
          <p className="text-xs text-muted-foreground">
            <span className="font-semibold text-foreground">내 글 제외 댓글 {stats.total}개</span>
            {' = '}
            {BUCKETS.filter(b => stats.buckets[b.key] > 0).map((b, i) => (
              <span key={b.key} title={b.hint}>
                {i > 0 ? ' + ' : null}
                {b.filter && query.reply === undefined
                  ? <Link href={`/replies?filter=${b.filter}`} className={`underline ${b.key === 'caution' ? 'font-bold text-[var(--thread-caution)]' : b.key === 'blank' ? 'font-bold text-[var(--thread-blank)]' : 'text-primary'}`}>{b.label} {stats.buckets[b.key]}</Link>
                  : `${b.label} ${stats.buckets[b.key]}`}
              </span>
            ))}
            {stats.buckets.blank > 0 ? ' · 본문 없음은 사진·스티커만 단 댓글이거나 봇일 수 있어 하트도 답글도 하지 않습니다.' : null}
          </p>
        ) : null}

        <SyncProgress rows={syncProgress} />

        {query.reply === undefined ? (
          <nav aria-label="댓글 필터" className="flex flex-wrap gap-1.5">
            {FILTERS.map((f) => {
              const active = filter === f.key
              return (
                <Link
                  key={f.key}
                  href={f.key === 'all' ? '/replies' : `/replies?filter=${f.key}`}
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
        ) : null}

        {groups.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p aria-label="색 구분" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {LEGEND.map((l) => (
                <span key={l.label} className={`${l.className} inline-flex items-center gap-1.5 !border-l-0 ![background:none] !shadow-none`}>
                  <span className="thread-dot" aria-hidden />{l.label}
                </span>
              ))}
            </p>
            <span className="ml-auto"><ThreadBulkToggle /></span>
          </div>
        ) : null}

        {groups.length === 0 ? (
          <Card>
            <EmptyState
              icon={MessageCircle}
              title={query.reply !== undefined ? '해당 댓글이 없습니다' : filter !== 'all' ? '조건에 맞는 댓글이 없습니다' : '수집된 댓글이 없습니다'}
              description={
                query.reply !== undefined ? '댓글 ID를 확인하거나 전체 댓글 목록으로 돌아가세요.'
                  : filter !== 'all' ? '다른 필터를 선택하거나 "지금 확인"으로 새 댓글을 가져오세요.'
                    : canCallApi
                      ? '최근 7일 안에 게시한 글에 댓글이 달리면 여기에 쌓입니다. 스케줄러가 꺼져 있으면 "지금 확인"을 눌러 가져오세요.'
                      : '토큰을 등록하면 댓글 확인 잡이 설정한 주기마다 내 게시물의 댓글을 가져옵니다.'
              }
            />
          </Card>
        ) : (
          groups.map((g) => (
            <ThreadGroup
              key={g.rootPostId ?? 'none'}
              id={String(g.rootPostId ?? 'none')}
              defaultOpen={openByDefault(g)}
              narrowed={filter !== 'all' || query.reply !== undefined}
              label={g.rootPostId ? `글 #${g.rootPostId}의 댓글` : '원글 기록 없는 댓글'}
              summary={<>
                <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
                  <ChevronRight size={16} className="text-[var(--thread-mine)] transition-transform duration-[180ms] group-open/thread:rotate-90" aria-hidden />
                  <span className="font-semibold text-[var(--thread-mine)]">내 글{g.rootPostId ? ` #${g.rootPostId}` : ''}</span>
                  {g.rootPublishedAt ? <span className="text-muted-foreground">{formatSeoul(g.rootPublishedAt)} 게시</span> : null}
                  <GroupSummary c={g.counts} />
                  <span className="ml-auto flex flex-wrap items-center gap-2">
                    {g.rootPostId && g.draftTargets.length ? (
                      <BulkDraftButton scope={g.rootPostId} ids={g.draftTargets} claudeReady={claudeReady} label="이 글 답글 초안" />
                    ) : null}
                    {g.rootPermalink ? (
                      <a href={g.rootPermalink} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 text-primary underline">
                        Threads에서 보기<ArrowUpRight size={12} aria-hidden />
                      </a>
                    ) : null}
                    {g.rootPostId ? <Link href={`/posts?post=${g.rootPostId}#post-${g.rootPostId}`} className="text-primary underline">원글 기록</Link> : null}
                  </span>
                </div>
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-[15px]">{g.rootText ?? '(원글 기록이 없습니다)'}</p>
              </>}
            >
              <ul className="mt-2 flex flex-col gap-2 md:ml-4">
                {g.comments.map((r) => (
                  <li key={r.id} id={`reply-${r.id}`}>
                    <ReplyCard
                      id={r.id}
                      author={r.author_username}
                      text={r.text}
                      permalink={r.permalink}
                      status={r.status}
                      isSpam={r.is_spam === 1}
                      spamScore={r.spam_score}
                      spamReason={r.spam_reason}
                      hidden={hiddenOf(r)}
                      timeLabel={timeLabelOf(r)}
                      rootText={null}
                      draftText={r.draft_text}
                      draftPostId={r.replied_post_id}
                      draftRevision={r.draft_revision}
                      rootPostId={r.root_post_id}
                      draftStatus={r.draft_status}
                      own={Boolean(r.is_reply_owned_by_me)}
                      draftStatusLabel={
                        r.draft_status
                          ? (STATUS_META[r.draft_status as keyof typeof STATUS_META]?.label ??
                            r.draft_status)
                          : null
                      }
                      claudeReady={claudeReady}
                      canCallApi={canCallApi}
                      level={r.level}
                      replyTo={r.reply_to}
                      cautionReason={r.caution_reason}
                      declined={r.declined_at !== null}
                      declineReason={r.decline_reason}
                      liked={r.liked_at !== null}
                      likeEligible={likeEligible(r)}
                      selfThreadText={r.self_thread_text}
                      ownedAnswerText={r.owned_answer_text}
                      openHref={r.permalink ?? g.rootPermalink}
                      followUps={r.follow_ups.map((f) => ({
                        id: f.id,
                        author: f.author_username,
                        text: f.text,
                        replyTo: f.reply_to,
                        timeLabel: timeLabelOf(f),
                        openHref: f.permalink ?? g.rootPermalink,
                        liked: f.liked_at !== null,
                        likeEligible: likeEligible(f),
                        cautionReason: f.caution_reason,
                        isSpam: f.is_spam === 1,
                        hidden: hiddenOf(f),
                        depth: f.depth,
                      }))}
                    />
                  </li>
                ))}
              </ul>
            </ThreadGroup>
          ))
        )}
      </div>
    </>
  )
}
