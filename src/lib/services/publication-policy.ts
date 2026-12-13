import { getDb } from '@/lib/db'
import { feedDailyMax } from '@/lib/feed-cap'
import { getSettings } from '@/lib/settings'
import { formatSeoul, parseDbTime, seoulDateKey, seoulParts, seoulToUtc, sqlTime, toIso } from '@/lib/time'
import type { PostRow } from '@/lib/services/queue'

export const CONTENT_FRESH_MINUTES = 120
export type PublicationGate = { kind: 'wait' | 'review'; message: string }
/** 신선도 검사에 걸렸을 때 남는 사유 — 자동 게시 모드는 이 사유의 글을 다시 써서 올린다 (stale-refresh) */
export const STALE_REVIEW_MESSAGE = `지난 날짜의 글이거나 작성·재확인·예약 시각에서 ${CONTENT_FRESH_MINUTES}분 넘게 지나 게시를 멈췄습니다. 내용을 확인하고 다시 승인하세요.`

/**
 * 신선도만 문제인 글인가. 'refresh' — 지금 다시 쓰면 바로 올라갈 수 있다. 'hold' — 다시 써도 지금은 못 올린다
 * (게시 가능 시간 밖·하루 상한·간격). null — 신선도 문제가 아니다.
 */
export function staleState(post: PostRow, now = new Date()): 'refresh' | 'hold' | null {
  const gate = publicationGate(post, now)
  if (gate?.message !== STALE_REVIEW_MESSAGE) return null
  const fresh = publicationGate({ ...post, content_checked_at: now.toISOString(), scheduled_at: null }, now)
  return fresh ? 'hold' : 'refresh'
}

/**
 * Called before preparation and again in the transaction immediately before sending.
 *
 * `manual` — 사람이 버튼(바로 게시·승인하고 게시·작성하고 게시)을 눌렀다. 게시 가능 시간은 스케줄러가 알아서
 * 올릴 때의 규칙이라 이때는 보지 않는다 (사용자가 정한 것: "수동으로 누르는 경우는 시간 제한 없어").
 */
export function publicationGate(post: PostRow, now = new Date(), opts: { manual?: boolean } = {}): PublicationGate | null {
  const checked = parseDbTime(post.content_checked_at ?? post.created_at)
  const scheduled = parseDbTime(post.scheduled_at)
  if (!checked || (post.scheduled_at !== null && !scheduled)) {
    return { kind: 'review', message: '글의 작성·예약 시각을 확인할 수 없습니다. 내용을 확인하고 다시 승인하세요.' }
  }
  const reference = Math.max(checked.getTime(), scheduled?.getTime() ?? 0)
  // 사람이 눌러 대기열에 넣은 글은 대기열이 답글 간격을 두느라 몇 시간씩 기다린다. 그 대기로 멈추지 않게 한다.
  if (!opts.manual && (now.getTime() - reference > CONTENT_FRESH_MINUTES * 60_000 ||
      (reference < now.getTime() && seoulDateKey(new Date(reference)) !== seoulDateKey(now)))) {
    return { kind: 'review', message: STALE_REVIEW_MESSAGE }
  }
  if (scheduled && scheduled > now) return { kind: 'wait', message: `${formatSeoul(post.scheduled_at)} 예약 시각까지 기다립니다.` }

  let settings: ReturnType<typeof getSettings>
  try {
    settings = getSettings({ strict: true })
  } catch {
    return { kind: 'wait', message: '게시 설정을 읽지 못해 게시를 보류합니다. 잠시 후 다시 확인하세요.' }
  }
  const { active_hours_start: start, active_hours_end: end, posts_per_day_max: daily, min_gap_minutes: gap } = settings
  if (![start, end, daily, gap].every(Number.isInteger) || start < 0 || end > 24 || start >= end ||
      daily < 0 || daily > 10 || gap < 0 || gap > 720) {
    return { kind: 'wait', message: '게시 시간·하루 상한·최소 간격 설정을 확인하세요.' }
  }
  const local = seoulParts(now)
  if (!opts.manual && (local.hour < start || local.hour >= end)) {
    return { kind: 'wait', message: `게시 가능 시간은 한국 시간 ${start}:00부터 ${end}:00 전까지입니다. 허용 시간에 다시 확인합니다.` }
  }
  const db = getDb()
  if (db.prepare("SELECT 1 FROM posts WHERE id<>? AND status='publishing' LIMIT 1").get(post.id)) {
    return { kind: 'wait', message: '다른 게시 작업이 진행 중입니다. 완료 후 다시 확인합니다.' }
  }
  // Replies/continuations use the same active hours but not the feed's daily cap/gap.
  if (post.type !== 'post') return null
  if (db.prepare(`SELECT 1 FROM posts WHERE id<>? AND type='post' AND status<>'published'
    AND (publication_uncertain=1 OR (COALESCE(threads_container_id,'')<>'' AND COALESCE(container_fingerprint,'')='')) LIMIT 1`).get(post.id)) {
    return { kind: 'wait', message: '이전 본글의 게시 결과가 불명확해 추가 본글 게시를 보류합니다. 실제 게시 여부를 먼저 확인하세요.' }
  }
  // 사람이 직접 누른 게시는 하루 상한·최소 간격을 보지 않는다 (2026-12-04 사용자: "상한에 도달하든 말든 내가 직접 게시 눌렀으면
  // 내가 우선이 되어야 하는 거 아니야?"). 상한·간격은 스케줄러가 알아서 올리는 글의 규칙이다. 위의 게시 중·결과 불명확 확인은 그대로다
  if (opts.manual) return null
  const count = db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE id<>@id AND type='post' AND status='published'
    AND ${sqlTime('published_at')}>=julianday(@start) AND ${sqlTime('published_at')}<julianday(@end)`)
    .get({ id: post.id, start: toIso(seoulToUtc(local.date, 0, 0)), end: toIso(seoulToUtc(local.date, 24, 0)) }) as { n: number }
  // 일상글 최대 + 쿠팡글 하루 몫 (2026-12-13 대개편 — 둘을 따로 센다)
  const maximum = feedDailyMax(settings)
  if (count.n >= maximum) return { kind: 'wait', message: `오늘 본글 게시 상한(${maximum}개)에 도달했습니다. 오늘은 추가로 게시하지 않습니다.` }
  const last = db.prepare(`SELECT published_at FROM posts WHERE id<>? AND type='post' AND status='published'
    AND published_at IS NOT NULL ORDER BY ${sqlTime('published_at')} DESC LIMIT 1`).get(post.id) as { published_at: string } | undefined
  const lastAt = parseDbTime(last?.published_at)
  if (lastAt && now.getTime() - lastAt.getTime() < gap * 60_000) {
    const remaining = Math.ceil((gap * 60_000 - (now.getTime() - lastAt.getTime())) / 60_000)
    return { kind: 'wait', message: `본글 최소 간격(${gap}분)까지 ${remaining}분 남아 게시를 보류합니다.` }
  }
  return null
}
