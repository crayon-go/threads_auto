import { MessageCircle } from 'lucide-react'
import { Alert, Card, EmptyState, LinkButton, PageHeader, Stat } from '@/components/ui'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { isMockMode } from '@/lib/env'
import { countRepliesByStatus, listRepliesForView } from '@/lib/services/reply-monitor'
import { listReplySyncForView } from '@/lib/services/reply-sync'
import { getSettings, hasToken } from '@/lib/settings'
import { STATUS_META } from '@/lib/status'
import { formatSeoul, timeAgo } from '@/lib/time'
import { CheckButton } from './check-button'
import { ReplyCard } from './reply-card'
import { SyncProgress } from './sync-progress'

export const dynamic = 'force-dynamic'

export default async function RepliesPage({ searchParams }: { searchParams: Promise<{ reply?: string | string[] }> }) {
  const query = await searchParams
  const replyId = typeof query.reply === 'string' && /^\d+$/.test(query.reply) && Number.isSafeInteger(Number(query.reply)) && Number(query.reply) > 0 ? Number(query.reply) : undefined
  const replies = query.reply !== undefined && !replyId ? [] : listRepliesForView(100, replyId)
  const counts = countRepliesByStatus()
  const syncProgress = listReplySyncForView()
  const settings = getSettings()
  const canCallApi = hasToken() || isMockMode()
  const claudeReady = isClaudeConfigured()

  const lastCheck = settings.last_reply_check_at
    ? `${timeAgo(settings.last_reply_check_at)} (${formatSeoul(settings.last_reply_check_at)})`
    : '아직 확인하지 않았습니다'

  return (
    <>
      <PageHeader
        title="답글 관리"
        description="댓글 맥락에 맞게 답변·감사·공감하거나 대화를 마무리합니다. 불필요한 응답은 생략합니다."
        action={<CheckButton canCallApi={canCallApi} />}
      />

      <div className="flex flex-col gap-3">
        {query.reply !== undefined ? (
          <Alert tone="info" title={replyId ? `댓글 #${replyId} 조회` : '올바른 댓글 ID가 아닙니다.'}>
            {replies.length ? '선택한 댓글과 원글을 확인하고 있습니다.' : '해당 댓글을 찾을 수 없습니다.'}
            <div className="mt-2"><LinkButton href="/replies">전체 답글</LinkButton></div>
          </Alert>
        ) : null}
        {!canCallApi ? (
          <Alert tone="warn" title="토큰이 없어 답글을 가져올 수 없습니다">
            설정 화면에서 Threads 액세스 토큰을 등록하세요. 자동 확인은 스케줄러가 실행 중일 때
            {settings.reply_check_interval_min}분 주기로 동작합니다.
          </Alert>
        ) : null}

        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <Stat label="미확인" value={counts.new} tone={counts.new > 0 ? 'warn' : 'default'} />
          <Stat label="초안 준비" value={counts.drafted} tone="accent" />
          <Stat label="답변 완료" value={counts.responded} />
          <Stat
            label="확인 주기"
            value={`${settings.reply_check_interval_min}분`}
            sub={`마지막 자동 확인 ${lastCheck}`}
          />
        </div>

        <SyncProgress rows={syncProgress} />

        {replies.length === 0 ? (
          <Card>
            <EmptyState
              icon={MessageCircle}
              title={query.reply !== undefined ? '해당 댓글이 없습니다' : '수집된 답글이 없습니다'}
              description={
                query.reply !== undefined ? '댓글 ID를 확인하거나 전체 답글 목록으로 돌아가세요.' : canCallApi
                  ? '최근 7일 안에 게시한 글에 답글이 달리면 여기에 쌓입니다. 방금 답글을 받았다면 "지금 확인"을 눌러 보세요.'
                  : '토큰을 등록하면 답글 확인 잡이 설정한 주기마다 내 게시물의 답글을 가져옵니다.'
              }
            />
          </Card>
        ) : (
          <ul className="flex flex-col gap-2">
            {replies.map((r) => (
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
                  hidden={r.hidden_at !== null || Boolean(r.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(r.hide_status))}
                  timeLabel={
                    r.timestamp ? `${timeAgo(r.timestamp)} 작성` : `${timeAgo(r.fetched_at)} 수집`
                  }
                  rootText={r.root_text}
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
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}
