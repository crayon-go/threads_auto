import Link from 'next/link'
import { ArrowUpRight, ChevronRight, HeartHandshake, MessageCircle } from 'lucide-react'
import { Alert, Card, EmptyState, LinkButton, PageHeader, Stat } from '@/components/ui'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { isMockMode } from '@/lib/env'
import { commentStats, listCommentGroups, replyDraftTargets, type CommentBucket, type CommentFilter, type CommentGroup, type CommentItem } from '@/lib/services/comment-threads'
import { listReplySyncForView } from '@/lib/services/reply-sync'
import { backgroundStatus, publishEtas } from '@/lib/services/background-work'
import { getSettings, hasToken } from '@/lib/settings'
import { STATUS_META } from '@/lib/status'
import { formatSeoul, timeAgo } from '@/lib/time'
import { BulkDraftButton } from './bulk-draft'
import { CheckButton } from './check-button'
import { CheckPostButton } from './check-post-button'
import { ReplyCard } from './reply-card'
import { ThreadFlag } from './thread-flag'
import { ThreadBulkToggle, ThreadGroup } from './thread-group'
import { levelName, threadClass } from './thread-level'
import { SyncProgress } from './sync-progress'
import { ShariList } from './shari-list'
import { listShariPeople } from '@/lib/services/shari-comments'
import { replyLookbackDays } from '@/lib/reply-settings'

export const dynamic = 'force-dynamic'

/**
 * 필터 = 댓글이 들어가는 칸. 칸끼리 겹치지 않아 숫자의 합이 전체와 같다. 순서는 할 일 → 끝난 일 → 응답하지 않는 것.
 * hint 는 버튼에 마우스를 올리면 보인다.
 */
const BUCKETS: { key: CommentBucket; label: string; hint: string }[] = [
  { key: 'reply', label: '생성 대기', hint: '답글을 달 댓글인데 아직 초안을 만들지 않았습니다. \'AI 답글 초안 모두 만들기\'나 카드의 \'답글 초안\'으로 만듭니다' },
  { key: 'drafted', label: '초안 생성', hint: 'AI 답글 초안을 만든 댓글. 아직 게시 전이며 카드의 \'승인하고 게시\'를 눌러야 나갑니다' },
  { key: 'responded', label: '답변 완료', hint: '답글을 단 댓글' },
  { key: 'follow_up', label: '대댓글', hint: '댓글이나 내 답글 밑에 달린 말. 답글은 달지 않습니다' },
  { key: 'caution', label: '주의', hint: '민감한 질문·정체 의심·스팸·숨김 댓글을 모아 확인합니다' },
  { key: 'blank', label: '본문 없음', hint: 'Threads API 가 글도 사진도 주지 않은 댓글. 스티커만 있거나 봇일 수 있어 답글을 달지 않습니다' },
  { key: 'ignored', label: '응답 안 함', hint: '직접 응답 안 함으로 표시했거나 답글 초안을 거절한 댓글·대댓글' },
  { key: 'skipped', label: 'AI 생략', hint: 'AI가 답할 필요 없다고 봤거나 상대가 댓글을 고쳐 초안을 취소한 댓글. 카드에 이유가 있습니다' },
]

const BUCKET_TONE: Partial<Record<CommentBucket, string>> = {
  caution: 'font-bold text-[var(--thread-caution)]',
  blank: 'font-bold text-[var(--thread-blank)]',
}

const hiddenOf = (r: CommentItem) =>
  r.hidden_at !== null || Boolean(r.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(r.hide_status))
/** 접힌 글 머리에 남은 일을 보여 준다. 0 인 항목은 빼고, 주의·본문 없음은 접혀 있어도 눈에 띄게 칠한다. */
function GroupSummary({ c, g }: { c: CommentGroup['counts']; g: CommentGroup }) {
  if (c.total === 0) {
    return (
      <span className="text-muted-foreground">
        {g.syncStatus === 'never'
          ? (g.inWindow ? "아직 댓글을 확인하지 않았습니다 — '지금 확인'을 누르세요" : '아직 댓글을 확인하지 않았습니다')
          : `댓글 0개${g.lastCheckedAt ? ` · ${timeAgo(g.lastCheckedAt)} 확인` : ''}`}
      </span>
    )
  }
  const text = [
    `댓글 ${c.total}개`,
    c.replyWaiting ? `생성 대기 ${c.replyWaiting}` : '',
    c.drafted ? `초안 생성 ${c.drafted}` : '',
    c.declined ? `응답 안 함 ${c.declined}` : '',
    c.skipped ? `AI 생략 ${c.skipped}` : '',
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
const openByDefault = (g: CommentGroup) => g.counts.replyWaiting + g.counts.drafted > 0

const LEGEND: { label: string; className: string }[] = [
  { label: '내 글·내 답글', className: 'thread-mine' },
  { label: levelName(1), className: threadClass(1) },
  { label: levelName(2), className: threadClass(2) },
  { label: `${levelName(3)} 이하`, className: threadClass(3) },
  { label: '주의', className: 'thread-caution' },
  { label: '본문 없음', className: 'thread-blank' },
]

const timeLabelOf = (r: CommentItem) => r.timestamp ? `${timeAgo(r.timestamp)} 작성` : `${timeAgo(r.fetched_at)} 수집`

/** 필터 버튼 하나. 0개인 칸도 보여 주되 흐리게 둔다 — 칸이 사라지면 합이 맞는지 볼 수 없다. */
function FilterLink({ href, active, label, count, title, tone }: { href: string; active: boolean; label: string; count: number; title: string; tone?: string }) {
  return (
    <Link
      href={href}
      title={title}
      aria-current={active ? 'true' : undefined}
      className={`inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 text-xs font-semibold transition-colors duration-[180ms] md:min-h-[32px] ${
        active
          ? 'border-primary bg-muted text-primary'
          : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground'
      } ${count === 0 && !active ? 'opacity-50' : ''}`}
    >
      <span className={active ? '' : tone}>{label}</span>
      <span className="tnum font-mono">{count}</span>
    </Link>
  )
}

export default async function RepliesPage({ searchParams }: { searchParams: Promise<{ reply?: string | string[]; filter?: string | string[] }> }) {
  const query = await searchParams
  const lookbackDays = replyLookbackDays()
  const replyId = typeof query.reply === 'string' && /^\d+$/.test(query.reply) && Number.isSafeInteger(Number(query.reply)) && Number(query.reply) > 0 ? Number(query.reply) : undefined
  const legacyFilter = query.filter === 'spam' ? 'caution' : query.filter === 'declined' ? 'ignored' : query.filter
  // 스하리 칸은 다른 칸과 겹치는 반하리 할 일 목록이라 필터 합에 넣지 않는다
  const shariView = query.reply === undefined && query.filter === 'shari'
  const filter: CommentFilter = BUCKETS.find(b => b.key === legacyFilter)?.key ?? 'all'
  const shariPeople = listShariPeople()
  const shariTodo = shariPeople.filter(p => p.doneAt === null).length
  const groups = shariView || (query.reply !== undefined && !replyId) ? [] : listCommentGroups({ filter, replyId })
  const stats = commentStats()
  const syncProgress = listReplySyncForView()
  const settings = getSettings()
  const canCallApi = hasToken() || isMockMode()
  const claudeReady = isClaudeConfigured()
  const draftTargets = replyDraftTargets()
  const work = backgroundStatus()
  const queuedDrafts = work.draftOrder.length + work.drafting.length
  const draftPosition = (id: number) => work.drafting.includes(id) ? 0 : work.draftOrder.includes(id) ? work.drafting.length + work.draftOrder.indexOf(id) + 1 : null
  const etas = publishEtas()

  const lastCheck = settings.last_reply_check_at
    ? `${timeAgo(settings.last_reply_check_at)} (${formatSeoul(settings.last_reply_check_at)})`
    : '아직 확인하지 않았습니다'

  return (
    <>
      <PageHeader
        title="받은 댓글"
        action={
          <div className="flex flex-wrap items-start justify-end gap-2">
            <BulkDraftButton scope="all" ids={draftTargets} claudeReady={claudeReady} label="AI 답글 초안 모두 만들기" queued={queuedDrafts} batch={work.batch} />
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

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          <Stat label="생성 대기" value={stats.replyWaiting} tone={stats.replyWaiting > 0 ? 'warn' : 'default'} />
          <Stat label="초안 생성" value={stats.drafted} tone="accent" sub="승인 대기 · 아직 게시 전" />
          <Stat label="주의" value={stats.caution} tone={stats.caution > 0 ? 'danger' : 'default'} />
          <Stat label="답변 완료" value={stats.responded} />
          <Stat
            label="확인 주기"
            value={`${settings.reply_check_interval_min}분`}
            sub={`마지막 자동 확인 ${lastCheck}`}
          />
        </div>


        <SyncProgress rows={syncProgress} />

        {query.reply === undefined ? (
          <nav aria-label="댓글 필터" className="flex flex-wrap items-center gap-1.5">
            <FilterLink href="/replies" active={filter === 'all' && !shariView} label="전체" count={stats.total} title="내 글을 뺀 모든 댓글. 오른쪽 칸들의 합과 같습니다" />
            <span aria-hidden className="text-xs text-muted-foreground">=</span>
            {BUCKETS.map((b, i) => (
              <span key={b.key} className="flex items-center gap-1.5">
                {i > 0 ? <span aria-hidden className="text-xs text-muted-foreground">+</span> : null}
                <FilterLink href={`/replies?filter=${b.key}`} active={!shariView && filter === b.key} label={b.label}
                  count={stats.buckets[b.key]} title={b.hint} tone={BUCKET_TONE[b.key]} />
              </span>
            ))}
            <span aria-hidden className="mx-1 h-6 w-px bg-border" />
            <Link href="/replies?filter=shari" aria-current={shariView ? 'true' : undefined}
              title="스하리·반하리 댓글을 단 사람 — 반하리를 가고 '반하리 완료'를 누릅니다. 답글은 따로 달립니다"
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 text-xs font-semibold transition-colors duration-[180ms] md:min-h-[32px] ${
                shariView ? 'border-pink-500 bg-pink-500 text-white' : 'border-pink-300 bg-pink-50 text-pink-700 hover:bg-pink-100'}`}>
              <HeartHandshake size={14} aria-hidden />스하리
              <span className="tnum font-mono">{shariTodo}</span>
            </Link>
          </nav>
        ) : null}

        {shariView ? (
          <ShariList people={shariPeople}
            timeLabels={Object.fromEntries(shariPeople.flatMap(p => p.comments.map(c => [c.id, `${timeAgo(c.at)} 작성`])))} />
        ) : null}

        {!shariView && groups.length > 0 ? (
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

        {shariView ? null : groups.length === 0 ? (
          <Card>
            <EmptyState
              icon={MessageCircle}
              title={query.reply !== undefined ? '해당 댓글이 없습니다' : filter !== 'all' ? '조건에 맞는 댓글이 없습니다' : '수집된 댓글이 없습니다'}
              description={
                query.reply !== undefined ? '댓글 ID를 확인하거나 전체 댓글 목록으로 돌아가세요.'
                  : filter !== 'all' ? '다른 필터를 선택하거나 "지금 확인"으로 새 댓글을 가져오세요.'
                    : canCallApi
                      ? `최근 ${lookbackDays}일 안에 올린 글의 댓글이 여기에 쌓입니다.`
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
                  <GroupSummary c={g.counts} g={g} />
                  <span className="ml-auto flex flex-wrap items-center gap-2">
                    {g.rootPostId && !g.inWindow ? (
                      <CheckPostButton postId={g.rootPostId} canCallApi={canCallApi} never={g.syncStatus === 'never'} lookbackDays={lookbackDays} />
                    ) : null}
                    {g.rootPostId && g.draftTargets.length ? (
                      <BulkDraftButton scope={g.rootPostId} ids={g.draftTargets} claudeReady={claudeReady} label="이 글 답글 초안" queued={queuedDrafts} batch={work.batch} />
                    ) : null}
                    {g.rootPermalink ? (
                      <a href={g.rootPermalink} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 text-primary underline">
                        Threads에서 보기<ArrowUpRight size={12} aria-hidden />
                      </a>
                    ) : null}
                  </span>
                </div>
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-[15px]">{g.rootText ?? '(원글 기록이 없습니다)'}</p>
              </>}
            >
              {g.comments.length === 0 ? (
                <p className="mt-2 text-xs text-muted-foreground md:ml-4">
                  {g.syncStatus === 'never'
                    ? (g.inWindow ? "아직 이 글의 댓글을 가져오지 않았습니다. 위의 '지금 확인'을 누르세요." : `게시한 지 ${lookbackDays}일이 지나 '지금 확인'이 보지 않는 글입니다. '이 글 댓글 확인'을 누르면 이 글의 댓글만 가져옵니다.`)
                    : '확인한 댓글이 없습니다.'}
                </p>
              ) : null}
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
                      draftPermalink={r.draft_permalink}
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
                      authorComments={r.author_comments}
                      mediaType={r.media_type}
                      mediaUrl={r.media_url}
                      draftQueuePosition={draftPosition(r.id)}
                      draftNote={r.draft_requested_at ? null : r.draft_error}
                      publishEta={r.replied_post_id === null ? null : etas.get(r.replied_post_id) ?? null}
                      publishError={r.draft_publish_error}
                      declineReason={r.decline_reason}
                      skipReason={r.skip_reason}
                      selfThreadText={r.self_thread_text}
                      ownedAnswerText={r.owned_answer_text}
                      openHref={r.permalink ?? g.rootPermalink}
                      followUps={r.follow_ups.map((f) => ({
                        id: f.id,
                        status: f.status,
                        author: f.author_username,
                        text: f.text,
                        replyTo: f.reply_to,
                        timeLabel: timeLabelOf(f),
                        openHref: f.permalink ?? g.rootPermalink,
                        cautionReason: f.caution_reason,
                        isSpam: f.is_spam === 1,
                        hidden: hiddenOf(f),
                        depth: f.depth,
                        authorComments: f.author_comments,
                        mediaType: f.media_type,
                        mediaUrl: f.media_url,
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
