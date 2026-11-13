/**
 * 자동 게시 모드에서 날짜를 넘긴 글을 알아서 처리한다 (2026-11-11 사용자: "알아서 처리하자").
 *
 * 승인된 글이 상한·간격·게시 시간 때문에 밀려 2시간을 넘기거나 날짜가 바뀌면 신선도 검사(publication-policy)에
 * 걸려 승인 대기로 떨어졌다 — 자동 게시를 켜 놨는데 아침마다 "승인하라" 가 떴다.
 * 이제 AI 가 쓴 본글은 승인 대기로 내리지 않는다.
 * - 지금 다시 써도 못 올리는 때(밤·상한·간격)는 승인 상태로 기다린다 → publishDue 가 건드리지 않는다.
 * - 올릴 수 있게 되면 지금 시각에 맞게 다시 쓰고(쿠팡글은 상품을 다시 고르고) 승인한다 → 다음 주기에 올라간다.
 * 사람이 고친 글(generated_by 가 'ai' 가 아님)은 예전처럼 사람에게 다시 묻는다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { refreshCoupangPost } from '@/lib/coupang/posts'
import { approvePost } from '@/lib/services/composer'
import { regeneratePost } from '@/lib/services/content-generator'
import { STALE_REVIEW_MESSAGE, staleState } from '@/lib/services/publication-policy'
import { getPost, type PostRow } from '@/lib/services/queue'
import { getSettings } from '@/lib/settings'
import { formatSeoul, nowIso, parseDbTime, seoulDateKey, seoulToUtc, SQL_NOW, sqlTime, toIso } from '@/lib/time'

/** 자동 처리 대상인가 — 자동 게시 모드 · AI 가 쓴 본글 · 대기열(사람이 누른 게시)에 없는 글 */
export function autoRefreshable(post: PostRow): boolean {
  return Boolean(getSettings().auto_publish) && post.type === 'post' && post.generated_by === 'ai' &&
    !post.publish_requested_at && !post.generation_token && !post.publication_uncertain
}

/**
 * 날짜를 넘긴 글 하나를 다시 써서 승인한다 (게시 주기마다, 한 번에 하나 — 다시 쓰는 데 30~60초 걸린다).
 * 승인 대기로 이미 떨어진 글(예전 규칙·게시 직전 검사)도 같이 줍는다.
 * @returns 다시 쓴 글 id. 없으면 null
 */
export async function refreshStaleAutoPosts(now = new Date()): Promise<number | null> {
  const rows = getDb().prepare(`SELECT * FROM posts
    WHERE type='post' AND generated_by='ai' AND publication_uncertain=0 AND generation_token IS NULL
      AND publish_requested_at IS NULL AND text<>''
      AND (status='approved' OR (status='pending' AND error=?))
    ORDER BY id LIMIT 20`).all(STALE_REVIEW_MESSAGE) as PostRow[]
  const target = rows.find((post) => autoRefreshable(post) && staleState(post, now) === 'refresh')
  if (!target) return null

  // 전날 글을 오늘 올리면 오늘 계획보다 하나 많아진다 — 그대로 두면 오늘 마지막 글이 상한에 걸려 또 다음 날로 넘어간다
  const reference = Math.max(parseDbTime(target.content_checked_at ?? target.created_at)?.getTime() ?? 0, parseDbTime(target.scheduled_at)?.getTime() ?? 0)
  const carried = seoulDateKey(new Date(reference)) < seoulDateKey(now)
  const result = target.kind === 'coupang'
    ? await refreshCoupangPost(target)
    : await rewriteAndApprove(target)
  if (result.ok) {
    logInfo('scheduler', `날짜를 넘긴 글 #${target.id} 을 지금에 맞게 다시 써서 올립니다`)
    if (carried) absorbTodaySlot(target, now)
    return target.id
  }
  // 다시 쓰지 못한 글은 사람에게 넘긴다 — 같은 글로 주기마다 비용을 쓰지 않게 사유를 바꿔 둔다
  getDb().prepare(`UPDATE posts SET status='pending', error=?, updated_at=${SQL_NOW}
    WHERE id=? AND status IN ('pending','approved') AND generation_token IS NULL`)
    .run(`날짜를 넘겨 자동으로 다시 쓰려 했지만 실패했습니다: ${result.error}`, target.id)
  logWarn('scheduler', `날짜를 넘긴 글 #${target.id} 을 다시 쓰지 못해 승인 대기로 돌립니다: ${result.error}`)
  return null
}

async function rewriteAndApprove(post: PostRow): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await regeneratePost(post.id, {
    expectedRevision: post.content_revision,
    preserveTopic: true,
    extraInstruction: `이 글은 ${formatSeoul(nowIso())} 에 올라간다. 처음 쓴 때와 날짜·시간대가 달라졌으니 ` +
      "'오늘·어젯밤·아침·퇴근길' 같은 시간 표현과 날씨·요일 언급을 지금에 맞게 고친다. 맞지 않으면 빼도 된다.",
  })
  if (!result.ok) return { ok: false, error: result.error }
  if (result.reviewReasons?.length) return { ok: false, error: `검토 필요: ${result.reviewReasons.join(' / ')}` }
  const current = getPost(post.id)
  if (!current) return { ok: false, error: '글을 찾을 수 없습니다.' }
  return approvePost(post.id, current.content_revision)
}

/**
 * 전날에서 넘어온 글이 오늘 아직 안 쓴 자리 하나를 대신한다 — 같은 종류(쿠팡·스하리·일반) 중 가장 가까운 자리,
 * 없으면 가장 가까운 일반글 자리. 쿠팡·스하리 자리는 다른 종류 글에 내주지 않는다.
 * (2026-11-13: 하루 상한에 걸린 글이 다음 날 자리를 밀어내 날마다 하나씩 넘어갈 뻔했다)
 */
export function absorbTodaySlot(post: Pick<PostRow, 'id' | 'kind'>, now = new Date()): number | null {
  const end = toIso(seoulToUtc(seoulDateKey(now), 24, 0))
  const slots = getDb().prepare(`SELECT id, kind FROM posts
    WHERE type='post' AND status='draft' AND text='' AND generation_token IS NULL AND threads_container_id IS NULL
      AND scheduled_at IS NOT NULL AND ${sqlTime('scheduled_at')} > julianday(@now) AND ${sqlTime('scheduled_at')} < julianday(@end)
      AND NOT EXISTS (SELECT 1 FROM post_media WHERE post_id=posts.id)
    ORDER BY ${sqlTime('scheduled_at')}`).all({ now: now.toISOString(), end }) as { id: number; kind: string | null }[]
  const slot = slots.find((s) => s.kind === post.kind) ?? slots.find((s) => s.kind === null)
  if (!slot) return null
  const res = getDb().prepare(`UPDATE posts SET status='rejected', error=?, content_revision=content_revision+1, updated_at=${SQL_NOW}
    WHERE id=? AND status='draft' AND text='' AND generation_token IS NULL`)
    .run(`어제 못 올린 글 #${post.id} 이 이 자리를 대신합니다.`, slot.id)
  if (!res.changes) return null
  logInfo('scheduler', `어제 못 올린 글 #${post.id} 이 오늘 자리 #${slot.id} 를 대신합니다 (하루 글 수 유지)`)
  return slot.id
}
