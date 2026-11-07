import { redirect } from 'next/navigation'
import { coupangInfoFor } from '@/lib/coupang/posts'
import { CoupangContext } from '../coupang/coupang-context'
import { Inbox } from 'lucide-react'
import { Alert, Card, EmptyState, LinkButton, PageHeader } from '@/components/ui'
import { postMediaViews } from '@/lib/media/post-preview'
import { getPost, listQueuePosts } from '@/lib/services/queue'
import { listUsableAssets } from '@/lib/services/media-manager'
import { formatSeoul } from '@/lib/time'
import { publishEtas } from '@/lib/services/background-work'
import { hasToken, getSettings } from '@/lib/settings'
import { isMockMode } from '@/lib/env'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { inQueue, queueHref, queueKindOf } from '@/lib/status'
import { QueueCard } from './queue-card'
import { GeneratePanel } from './generate-panel'
import { CandidateBatch } from './candidate-batch'
import { TopicDelete } from './topic-delete'
import { candidateBatches } from '@/lib/services/post-candidates'
import { listStyles } from '@/lib/services/writing-styles'
import { feedbackForPosts } from '@/lib/services/post-feedback'
import { topicReady } from '@/lib/services/topic-readiness'
import { MediaStrip } from '@/components/media-strip'
import type { PostRow } from '@/lib/services/queue'

export const dynamic = 'force-dynamic'

/** 주제 머리 색 — 이웃한 주제끼리 확실히 달라 보이게 고른 다섯 가지 */
const TOPIC_COLORS = ['#2563eb', '#0d9488', '#7c3aed', '#d97706', '#db2777']

export default async function QueuePage({ searchParams }: { searchParams: Promise<{ post?: string | string[] }> }) {
  const query = await searchParams
  const postId = typeof query.post === 'string' && /^\d+$/.test(query.post) && Number.isSafeInteger(Number(query.post)) && Number(query.post) > 0 ? Number(query.post) : undefined
  // Recover old local work before reading the rows displayed on this request.
  const batches = query.post === undefined ? candidateBatches() : []
  const selected = postId ? getPost(postId) : undefined
  // 답글은 답글 승인 큐에서 본다 — 예전 링크(/queue?post=답글)도 그리로 보낸다
  if (selected && queueKindOf(selected.type) === 'reply') redirect(queueHref(selected))
  const posts = query.post !== undefined
    ? selected && inQueue(selected) ? [selected] : []
    : listQueuePosts('post')
  const media = postMediaViews(posts.map((p) => p.id))
  const feedback = feedbackForPosts(posts.map(p => p.id))
  const settings = getSettings()
  const canPublish = hasToken() || isMockMode()
  const etas = publishEtas()
  const coupang = coupangInfoFor(posts.filter((p) => p.kind === 'coupang').map((p) => p.id))
  // 후보 묶음은 따로 모아 보여 준다. 아직 하나도 안 만들어진 묶음도 진행을 보여야 한다
  const styles = new Map(listStyles().map((st) => [st.id, st]))
  const loose = posts.filter((p) => p.candidate_batch === null || !batches.some((b) => b.id === p.candidate_batch))

  // 첨부 선택지에 실제 재고를 보여 준다 — 없는 사진을 고르고 나서야 알게 되는 걸 막는다.
  // 검사를 통과한 것만 센다 (검사 대기·격리된 사진은 배정되지 않는다)
  const usable = listUsableAssets()
  const images = usable.filter((a) => a.kind === 'image' && a.active_variant_id !== null)
  const personImages = images.filter((a) => a.subject === 'person').length
  const sceneImages = images.filter((a) => a.subject === 'scene').length
  const inboxVideos = usable.filter((a) => a.kind === 'video').length
  // 예전 저장값(사진 1~3장)은 고를 수 없게 됐으므로 자동으로 보여 준다
  const savedMedia = ['none', 'auto', 'person', 'scene', 'video'].includes(settings.generate_media) ? settings.generate_media : 'auto'

  return (
    <>
      <PageHeader
        title="메시지 승인 큐"
        action={<div className="flex flex-wrap gap-2"><LinkButton href="/posts">직접 작성</LinkButton><LinkButton href="/queue/history">생성 이력</LinkButton></div>}
      />
      <div className="flex flex-col gap-3">
        {query.post !== undefined ? (
          <Alert tone="info" title={postId ? `게시물 #${postId}` : '올바른 게시물 ID가 아닙니다.'}>
            {selected && !inQueue(selected) ? '이 글은 더 이상 승인 큐에 없습니다. 게시물 기록에서 현재 상태를 확인하세요.' : !selected ? '게시물을 찾을 수 없습니다.' : '선택한 게시물을 확인하고 있습니다.'}
            <div className="mt-2 flex gap-2">
              {selected ? <LinkButton href={`/posts?post=${selected.id}#post-${selected.id}`}>게시물 기록</LinkButton> : null}
              <LinkButton href="/queue">메시지 승인 큐</LinkButton>
            </div>
          </Alert>
        ) : null}
        {settings.auto_publish ? (
          <Alert tone="warn" title="자동 게시 모드가 켜져 있습니다">
            스케줄러가 만든 글은 이 큐를 거치지 않고 바로 게시됩니다.
          </Alert>
        ) : null}

        <GeneratePanel
          claudeReady={isClaudeConfigured()}
          personImages={personImages}
          sceneImages={sceneImages}
          inboxVideos={inboxVideos}
          defaults={{
            angle: settings.generate_angle,
            voice: settings.generate_voice,
            media: savedMedia,
          }}
        />

        {query.post === undefined ? <p className="text-sm text-muted-foreground">
          주제 {new Set(posts.map((p) => p.topic_group ?? p.id)).size}개 · 글 {posts.length}개
        </p> : null}

        {batches.map((b) => {
          const items = posts.filter((p) => p.candidate_batch === b.id)
          // 주제마다 묶는다 — 같은 주제(topic_group)의 스타일 글들. 묶음 번호가 없으면 혼자인 주제다
          const topics = new Map<number, PostRow[]>()
          for (const p of items) {
            const key = p.topic_group ?? p.id
            topics.set(key, [...(topics.get(key) ?? []), p])
          }
          return (
            <CandidateBatch key={b.id} batch={b} shown={topics.size}>
              <ol className="flex flex-col gap-6">
                {[...topics.entries()].map(([key, group], ti) => {
                  const shared = group.map((p) => media.get(p.id) ?? []).find((m) => m.length > 0) ?? []
                  // 주제마다 색을 돌려 칠해 어디서 주제가 바뀌는지 바로 보이게 한다
                  const color = TOPIC_COLORS[ti % TOPIC_COLORS.length]
                  // 같은 주제의 글이 모두 같은 검토 메모를 가지면 (주제의 사실에 대한 것이다) 주제 머리에 한 번만 보인다
                  const sharedError = group[0].error && group.every((p) => p.error === group[0].error) ? group[0].error : null
                  const ready = topicReady(group)
                  const failedTopic = group.every((p) => !p.text?.trim() && !p.generation_token) && group.some((p) => p.error)
                  return (
                    <li key={key} className="overflow-hidden rounded-[var(--radius-lg)] border-2" style={{ borderColor: color }}>
                      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-white" style={{ background: color }}>
                        {failedTopic ? <span className="text-[15px] font-semibold">본문 생성 실패</span> : null}
                        {ready && !b.finished ? <span className="text-xs">이 주제는 검토 가능</span> : null}
                        {group[0].topic_tag ? <span className="text-[15px] opacity-90">#{group[0].topic_tag}</span> : null}
                        <TopicDelete topicGroup={key} disabled={!ready && !failedTopic} />
                      </div>
                      <div className="p-2" style={{ background: `color-mix(in srgb, ${color} 6%, var(--c-card))` }}>
                      {shared.length ? <div className="mb-2 px-1"><MediaStrip items={shared} quiet /></div> : null}
                      {sharedError && !failedTopic ? <div className="mb-2 px-1"><Alert tone="warn">{sharedError}</Alert></div> : null}
                      {/* 스타일 5개를 옆으로 — 넓으면 한 줄에 5개, 보통은 3개·2개로 나눠 두 줄, 좁으면 2개·1개 */}
                      <ul className="grid gap-2 md:grid-cols-2 lg:grid-cols-3 min-[106rem]:grid-cols-5">
                        {group.map((p) => (
                          <li key={p.id} id={`post-${p.id}`} className="h-full">
                            <QueueCard post={p} media={failedTopic ? media.get(p.id) ?? [] : []} canPublish={canPublish}
                              feedback={feedback.get(p.id)}
                              scheduledLabel={p.scheduled_at ? `예정 ${formatSeoul(p.scheduled_at)}` : '예약 시각 없음'}
                              publishEta={etas.get(p.id) ?? null}
                              variant={failedTopic ? null : { styleName: p.style_id ? styles.get(p.style_id)?.name ?? null : null,
                                styleDescription: p.style_id ? styles.get(p.style_id)?.description ?? null : null, ready, errorShownAbove: sharedError !== null }} />
                          </li>
                        ))}
                      </ul>
                      </div>
                    </li>
                  )
                })}
              </ol>
            </CandidateBatch>
          )
        })}

        {loose.length === 0 && batches.length > 0 ? null : loose.length === 0 ? (
          <Card>
            <EmptyState
              icon={Inbox}
              title="승인 대기 중인 글이 없습니다"
            />
          </Card>
        ) : (
          <ul className="flex flex-col gap-2">
            {loose.map((p) => (
              <li key={p.id} id={`post-${p.id}`}>
                <QueueCard
                  post={p}
                  feedback={feedback.get(p.id)}
                  media={media.get(p.id) ?? []}
                  canPublish={canPublish}
                  scheduledLabel={
                    p.scheduled_at ? `예정 ${formatSeoul(p.scheduled_at)}` : '예약 시각 없음'
                  }
                  publishEta={etas.get(p.id) ?? null}
                  context={p.kind === 'coupang' ? <CoupangContext info={coupang.get(p.id)} empty={!p.text} /> : undefined}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}
