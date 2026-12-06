/**
 * 인사이트 수집 — 계정 스냅샷 + 게시물별 지표.
 *
 * 왜 스냅샷을 쌓는가
 *   Threads 인사이트 API 는 "지금까지의 누적" 만 돌려준다. 어제보다 얼마나 늘었는지는
 *   알려주지 않는다. 그래서 6시간마다 누적값을 그대로 한 줄씩 적어 두고, 증감은 우리가
 *   두 스냅샷의 차이로 계산한다. 이게 없으면 "이번 주에 팔로워가 몇 명 늘었나" 를 영원히
 *   알 수 없다.
 *
 * 설계 결정
 * 1. **팔로워 수를 다른 지표와 분리해 호출한다.** `followers_count` 는 `since`/`until` 을
 *    지원하지 않고, Graph API 는 metric 하나가 거부되면 응답 전체를 에러로 준다.
 *    팔로워는 이 대시보드의 핵심 지표라 다른 지표의 실패에 끌려 내려가면 안 된다.
 * 2. **값이 전부 null 이면 스냅샷을 저장하지 않는다.** 빈 줄이 쌓이면 차트에 구멍이 아니라
 *    0 으로 꺾이는 선이 생겨 추이를 잘못 읽게 된다.
 * 3. **게시물 지표는 최근 30일만 갱신한다.** 오래된 글의 수치는 거의 고정이고, 게시물 하나당
 *    API 호출 1회라 전체를 매번 돌면 호출 쿼터를 지표 수집에 다 쓴다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { trackMenuWork } from './menu-work'
import {
  ThreadsApiError,
  USER_TOTAL_METRICS,
  getMediaInsights,
  getUserInsights,
  type InsightMap,
  type InsightsCredential,
} from '@/lib/clients/threads'
import { getDb } from '@/lib/db'
import { isMockMode } from '@/lib/env'
import { getSettings } from '@/lib/settings'
import { SQL_NOW, parseDbTime, sqlTime } from '@/lib/time'
import { apiPause } from '@/lib/api-block'

/** 게시물 지표를 갱신할 기간. 이보다 오래된 글의 수치는 사실상 움직이지 않는다. */
const POST_LOOKBACK_DAYS = 30

/**
 * 게시물별 **최신** 지표 한 줄만 남기는 조인 조각.
 *
 * 최신 판정에 `MAX(taken_at)` 이 아니라 `MAX(id)` 를 쓰는 이유: `taken_at` 은 초 단위라
 * "지금 수집" 을 연달아 누르면 같은 초의 행이 둘 생길 수 있고, 그러면 조인이 두 행에 모두
 * 걸려 게시물 수와 평균이 부풀려진다. id 는 AUTOINCREMENT 라 항상 단조 증가한다.
 */
const LATEST_METRIC_JOIN = `
  JOIN (SELECT post_id, MAX(id) AS mid FROM post_metrics GROUP BY post_id) last
    ON last.post_id = p.id
  JOIN post_metrics m ON m.id = last.mid`

/** 한 사이클에 인사이트를 조회할 게시물 수 상한. 호출 쿼터를 지표 수집이 독점하지 않게. */
const POST_LIMIT = 40

export type SnapshotRow = {
  id: number
  taken_at: string
  followers_count: number | null
  views: number | null
  likes: number | null
  replies: number | null
  reposts: number | null
  quotes: number | null
  clicks: number | null
}

export type PostMetricRow = {
  id: number
  post_id: number
  taken_at: string
  views: number | null
  likes: number | null
  replies: number | null
  reposts: number | null
  quotes: number | null
  shares: number | null
}

export type CollectResult = {
  /** 계정 스냅샷을 남겼는지 */
  snapshot: boolean
  /** 지표를 갱신한 게시물 수 */
  postsUpdated: number
  /** 값이 비어서 건너뛴 게시물 수 (REPOST_FACADE 등) */
  postsSkipped: number
  errors: string[]
  /**
   * Meta 가 계정·앱 단위로 API 를 막은 상태.
   *
   * 별도 필드로 두는 이유: 화면이 "수집 실패: <원문>" 을 보여 주면 사용자가 우리 코드나
   * 토큰을 의심하게 된다. 이 경우만은 무엇을 해야 하는지 따로 안내해야 한다.
   */
  blocked: boolean
  /** Stop feedback must not present an old account's completed work as the new account's data. */
  connectionChanged?: boolean
}

/* ── 조회 ─────────────────────────────────────────────────── */

/** 최근 스냅샷 (오래된 것 → 최신 순). 차트가 시간 순서를 그대로 쓸 수 있게 정렬해서 준다. */
export function listSnapshots(limit = 120): SnapshotRow[] {
  const rows = getDb()
    .prepare(`SELECT * FROM metrics_snapshots WHERE ${sqlTime('taken_at')} IS NOT NULL
      ORDER BY ${sqlTime('taken_at')} DESC, id DESC LIMIT ?`)
    .all(limit) as SnapshotRow[]
  return rows.reverse()
}

export function latestSnapshot(): SnapshotRow | undefined {
  return getDb().prepare(`SELECT * FROM metrics_snapshots WHERE ${sqlTime('taken_at')} IS NOT NULL
    ORDER BY ${sqlTime('taken_at')} DESC, id DESC LIMIT 1`).get() as
    | SnapshotRow
    | undefined
}

/**
 * 기준 시각보다 앞선 스냅샷 중 가장 최신 것.
 * "7일 전 대비 증감" 을 구할 때, 정확히 7일 전 스냅샷이 없어도 (수집 실패·서버 정지)
 * 그 이전의 가장 가까운 값을 기준으로 삼아 증감을 보여 준다.
 */
export function snapshotBefore(iso: string): SnapshotRow | undefined {
  const at = parseDbTime(iso)
  if (!at) return undefined
  return getDb()
    .prepare(`SELECT * FROM metrics_snapshots WHERE ${sqlTime('taken_at')} <= julianday(?)
      ORDER BY ${sqlTime('taken_at')} DESC, id DESC LIMIT 1`)
    .get(at.toISOString()) as SnapshotRow | undefined
}

/** 게시물별 최신 지표. post_id → 지표. */
export function latestPostMetrics(): Map<number, PostMetricRow> {
  const rows = getDb()
    .prepare(
      `SELECT pm.* FROM post_metrics pm
        JOIN (SELECT post_id, MAX(id) AS mid FROM post_metrics GROUP BY post_id) last
          ON last.mid = pm.id`,
    )
    .all() as PostMetricRow[]
  return new Map(rows.map((r) => [r.post_id, r]))
}

/* ── 수집 ─────────────────────────────────────────────────── */

function hasAnyValue(map: InsightMap): boolean {
  return Object.values(map).some((v) => v !== null)
}

/**
 * 계정 인사이트 스냅샷 1건.
 *
 * 팔로워 호출과 나머지 호출을 각각 try 로 감싸 **한쪽이 실패해도 다른 쪽은 저장한다.**
 * 특히 `clicks` 는 링크를 한 번도 붙이지 않은 계정에서 빈 응답이 오는데, 그것 때문에
 * 팔로워 추이가 끊기면 대시보드의 가장 중요한 선이 사라진다.
 */
async function collectAccountSnapshot(errors: string[], credential: InsightsCredential, assertCurrent: () => void): Promise<{ snapshot: boolean; halted?: ThreadsApiError }> {
  let totals: InsightMap = {}
  let followers: InsightMap = {}
  let halted: ThreadsApiError | undefined

  try {
    assertCurrent()
    totals = await getUserInsights(USER_TOTAL_METRICS, { expectedCredential: credential })
    assertCurrent()
  } catch (e) {
    assertCurrent()
    const msg = e instanceof Error ? e.message : String(e)
    errors.push(`계정 지표: ${msg}`)
    // 계정 차단은 모든 엔드포인트가 같은 오류를 준다 → 팔로워 호출도 낭비다
    if (
      e instanceof ThreadsApiError &&
      (e.requestSent === false || e.isAuthError || e.isRateLimited || e.isAccessBlocked || e.isPermissionError)
    ) {
      throw e
    }
  }

  try {
    assertCurrent()
    followers = await getUserInsights(['followers_count'], { expectedCredential: credential })
    assertCurrent()
  } catch (e) {
    assertCurrent()
    const msg = e instanceof Error ? e.message : String(e)
    errors.push(`팔로워 수: ${msg}`)
    if (e instanceof ThreadsApiError && (e.requestSent === false || e.isAuthError || e.isRateLimited || e.isAccessBlocked || e.isPermissionError)) halted = e
  }

  const merged: InsightMap = { ...totals, ...followers }
  if (!hasAnyValue(merged)) {
    logWarn('metrics', '계정 지표가 비어 있어 스냅샷을 남기지 않았습니다')
    return { snapshot: false, halted }
  }

  getDb().transaction(() => {
    assertCurrent()
    getDb()
    .prepare(
      `INSERT INTO metrics_snapshots
         (taken_at, followers_count, views, likes, replies, reposts, quotes, clicks)
       VALUES (${SQL_NOW}, @followers_count, @views, @likes, @replies, @reposts, @quotes, @clicks)`,
    )
    .run({
      followers_count: merged.followers_count ?? null,
      views: merged.views ?? null,
      likes: merged.likes ?? null,
      replies: merged.replies ?? null,
      reposts: merged.reposts ?? null,
      quotes: merged.quotes ?? null,
      clicks: merged.clicks ?? null,
    })
    assertCurrent()
  }).immediate()
  return { snapshot: true, halted }
}

type TargetPost = { id: number; threads_media_id: string; published_time: number }
const POST_CURSOR_KEY = 'metrics_post_cursor'

function postCursor(credential: InsightsCredential): { time: number | null; id: number } {
  const row = getDb().prepare('SELECT value FROM work_state WHERE key=?').get(POST_CURSOR_KEY) as { value: string } | undefined
  try {
    const cursor = JSON.parse(row?.value ?? 'null')
    if (cursor && cursor.userId === credential.userId && cursor.revision === credential.revision &&
        typeof cursor.time === 'number' && Number.isFinite(cursor.time) && Number.isSafeInteger(cursor.id) && cursor.id > 0) {
      return cursor
    }
  } catch { /* An obsolete/malformed cursor starts a new round. */ }
  return { time: null, id: 0 }
}

const TARGET_WHERE = `status='published' AND publication_uncertain=0 AND COALESCE(threads_media_id,'')<>'' AND threads_removed_at IS NULL`

/**
 * 먼저 볼 게시물 (2026-12-06) — 올라간 지 PRIORITY_DAYS 안의 본글, 그리고 같은 기간의 아직 지표가 없는 이어쓰기·답글.
 * 순환만 하던 때는 30일치 848개(그중 답글 694개)를 40개씩 돌아서 새 본글이 첫 지표를 받기까지 닷새 가까이 걸렸다.
 * 그동안 쿠팡 클릭률·패션 몫 조정이 조회수를 못 받아 멈춰 있었다.
 * 값이 영영 안 오는 글이 자리를 계속 차지하지 않게 기간을 짧게 두고, 순환 몫(POST_LIMIT - PRIORITY_LIMIT 이상)은 남긴다.
 */
const PRIORITY_DAYS = 3
const PRIORITY_LIMIT = 30

function priorityPosts(): TargetPost[] {
  return getDb()
    .prepare(
      `SELECT id, threads_media_id, ${sqlTime('published_at')} AS published_time FROM posts p
        WHERE ${TARGET_WHERE} AND ${sqlTime('published_at')} >= julianday('now', @since)
          AND (type='post' OR NOT EXISTS (SELECT 1 FROM post_metrics m WHERE m.post_id=p.id))
        ORDER BY CASE WHEN type<>'post' THEN 2 WHEN EXISTS (SELECT 1 FROM post_metrics m WHERE m.post_id=p.id) THEN 1 ELSE 0 END,
          published_time DESC, id DESC
        LIMIT @limit`,
    )
    .all({ since: `-${PRIORITY_DAYS} days`, limit: PRIORITY_LIMIT }) as TargetPost[]
}

/** 차례로 돌며 볼 게시물 — 30일 안의 전부를 커서 다음부터. 이어쓰기·답글도 포함한다 (어느 형태가 잘 먹혔는지 비교해야 한다) */
function rotationPosts(credential: InsightsCredential, skip: number[], limit: number): TargetPost[] {
  if (limit <= 0) return []
  const cursor = postCursor(credential)
  return getDb()
    .prepare(
      `SELECT id, threads_media_id, ${sqlTime('published_at')} AS published_time FROM posts
        WHERE ${TARGET_WHERE} AND ${sqlTime('published_at')} >= julianday('now', @since)
          AND id NOT IN (SELECT value FROM json_each(@skip))
        ORDER BY CASE WHEN @time IS NULL OR ${sqlTime('published_at')} < @time
          OR (${sqlTime('published_at')} = @time AND id < @id) THEN 0 ELSE 1 END,
          published_time DESC,id DESC
        LIMIT @limit`,
    )
    .all({ since: `-${POST_LOOKBACK_DAYS} days`, skip: JSON.stringify(skip), time: cursor.time, id: cursor.id, limit }) as TargetPost[]
}

/** 이번에 지표를 볼 게시물 — 먼저 볼 것, 남은 자리는 차례로 */
function targetPosts(credential: InsightsCredential): (TargetPost & { rotation: boolean })[] {
  const first = priorityPosts()
  const rest = rotationPosts(credential, first.map((p) => p.id), POST_LIMIT - first.length)
  return [...first.map((p) => ({ ...p, rotation: false })), ...rest.map((p) => ({ ...p, rotation: true }))]
}

/**
 * 잡 본체. 계정 스냅샷 → 최근 게시물 지표.
 *
 * 토큰이 없으면 조용히 끝낸다 (목업 모드는 예외). 첫 셋업 전에는 6시간마다 에러 로그가
 * 쌓이는 것이 정상 동작보다 더 방해가 된다.
 */
declare global {
  var __threadsAutoMetricsCollection: Promise<CollectResult> | undefined
}

export function collectMetrics(): Promise<CollectResult> {
  // Manual collection and cron can overlap, including across Next route bundles.
  return globalThis.__threadsAutoMetricsCollection ??= trackMenuWork('metrics', collectMetricsImpl)
    .finally(() => { globalThis.__threadsAutoMetricsCollection = undefined })
}

async function collectMetricsImpl(): Promise<CollectResult> {
  const result: CollectResult = {
    snapshot: false,
    postsUpdated: 0,
    postsSkipped: 0,
    errors: [],
    blocked: false,
  }
  const settings = getSettings({ strict: true })
  const credential: InsightsCredential = Object.freeze({ token: settings.threads_access_token,
    revision: settings.token_credential_revision, userId: settings.threads_user_id })
  const assertCurrent = () => {
    const current = getSettings({ strict: true })
    if (current.threads_access_token !== credential.token || current.token_credential_revision !== credential.revision ||
        current.threads_user_id !== credential.userId) {
      result.connectionChanged = true
      throw new Error('수집 중 계정 연결이 변경돼 새 요청과 미완료 결과 저장을 중단했습니다.')
    }
  }
  if (!credential.token && !isMockMode()) return result
  const pause = apiPause('insights')
  if (pause) return { ...result, blocked: pause.reason === 'access', errors: [pause.message] }

  try {
    const collected = await collectAccountSnapshot(result.errors, credential, assertCurrent)
    result.snapshot = collected.snapshot
    assertCurrent()
    if (collected.halted) {
      result.blocked = collected.halted.isAccessBlocked
      return result
    }
  } catch (e) {
    // 인증 실패·쿼터 초과·계정 차단은 게시물 지표도 똑같이 실패한다 → 호출을 더 낭비하지 않는다
    const msg = e instanceof Error ? e.message : String(e)
    if (e instanceof ThreadsApiError && e.isAccessBlocked) {
      result.blocked = true
      logError('metrics', 'Meta 가 API 접근을 차단해 지표를 수집할 수 없습니다')
    } else {
      logError('metrics', `지표 수집 중단: ${msg}`)
    }
    result.errors.push(msg)
    return result
  }

  const posts = targetPosts(credential)
  const insert = getDb().prepare(
    `INSERT INTO post_metrics (post_id, taken_at, views, likes, replies, reposts, quotes, shares)
     VALUES (@post_id, ${SQL_NOW}, @views, @likes, @replies, @reposts, @quotes, @shares)`,
  )

  for (const post of posts) {
    let fetched = false
    try {
      assertCurrent()
      const pause = apiPause('insights')
      if (pause) { result.errors.push(pause.message); result.blocked = pause.reason === 'access'; break }
      // Persist attempts, not just successes: empty/error-only posts must not keep
      // older posts outside the first 40 forever. Resume chronologically, then wrap.
      // 커서는 차례로 돈 게시물만 옮긴다 — 먼저 본 글이 순환 위치를 건너뛰게 하지 않는다
      if (post.rotation) getDb().prepare('INSERT INTO work_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(POST_CURSOR_KEY, JSON.stringify({ time: post.published_time, id: post.id, userId: credential.userId, revision: credential.revision }))
      const insights = await getMediaInsights(post.threads_media_id, { expectedCredential: credential })
      fetched = true
      assertCurrent()

      // REPOST_FACADE can return no values; do not record missing metrics as zero.
      if (!hasAnyValue(insights)) {
        result.postsSkipped++
        continue
      }
      const stored = getDb().transaction(() => {
        assertCurrent()
        const current = getDb().prepare("SELECT threads_media_id FROM posts WHERE id=? AND status='published' AND publication_uncertain=0")
          .get(post.id) as { threads_media_id: string } | undefined
        if (current?.threads_media_id !== post.threads_media_id) return false
        insert.run({
          post_id: post.id,
          views: insights.views ?? null,
          likes: insights.likes ?? null,
          replies: insights.replies ?? null,
          reposts: insights.reposts ?? null,
          quotes: insights.quotes ?? null,
          shares: insights.shares ?? null,
        })
        assertCurrent()
        return true
      }).immediate()
      if (stored) result.postsUpdated++
      else result.errors.push(`#${post.id}: 게시물 연결이 변경돼 지표를 저장하지 않았습니다.`)
    } catch (e) {
      let failure = e
      let scopeUnavailable = false
      try { assertCurrent() } catch (changed) { failure = changed; scopeUnavailable = true }
      const msg = failure instanceof Error ? failure.message : String(failure)
      result.errors.push(`#${post.id}: ${msg}`)
      // A storage/local failure is not permission to spend more API calls on later posts.
      if (scopeUnavailable || fetched || !(e instanceof ThreadsApiError)) break
      // 토큰이 죽었거나 쿼터를 넘겼거나 차단됐으면 나머지 게시물도 전부 실패한다 → 즉시 중단
      if (e instanceof ThreadsApiError) {
        if (e.isAccessBlocked) result.blocked = true
        if (e.requestSent === false || e.isAuthError || e.isRateLimited || e.isAccessBlocked || e.isPermissionError) break
      }
    }
  }

  const summary = `${result.connectionChanged ? '지표 수집 중단' : '지표 수집 완료'} — 게시물 ${result.postsUpdated}건${
    result.postsSkipped > 0 ? `, 값 없음 ${result.postsSkipped}건` : ''
  }`
  if (result.errors.length > 0) {
    logWarn('metrics', `${summary} (실패 ${result.errors.length}건)`, {
      errors: result.errors.slice(0, 5),
    })
  } else {
    logInfo('metrics', summary)
  }
  return result
}

/* ── 분석 집계 ─────────────────────────────────────────────── */

/**
 * 두 스냅샷의 차이. 누적값끼리 빼서 "이 기간에 늘어난 양" 을 만든다.
 * 기준 스냅샷이 없거나 어느 한쪽 값이 null 이면 null — 0 과 구분해야 한다
 * ("변화 없음" 과 "알 수 없음" 은 다른 정보다).
 */
export function diff(a: number | null | undefined, b: number | null | undefined): number | null {
  if (typeof a !== 'number' || typeof b !== 'number') return null
  return a - b
}

export type AnglePerformance = {
  angle: string
  posts: number
  avgViews: number | null
  avgLikes: number | null
  avgReplies: number | null
}

/**
 * 글의 결(angle)별 평균 성과.
 *
 * 이 화면의 목적은 순위 자체가 아니라 **"다음에 어떤 결로 쓸지" 를 정하는 것**이다.
 * 그래서 게시물별 최신 지표만 쓰고(시계열 평균이 아니라), 표본이 적은 결도 숨기지 않고
 * 게시물 수를 함께 보여 준다 — 1건짜리 평균을 신뢰하지 않도록.
 */
export function anglePerformance(): AnglePerformance[] {
  return getDb()
    .prepare(
      `SELECT p.angle AS angle,
              COUNT(*) AS posts,
              AVG(m.views)   AS avgViews,
              AVG(m.likes)   AS avgLikes,
              AVG(m.replies) AS avgReplies
         FROM posts p
         ${LATEST_METRIC_JOIN}
        WHERE p.angle IS NOT NULL AND p.status='published'
        GROUP BY p.angle
        ORDER BY avgViews DESC`,
    )
    .all() as AnglePerformance[]
}

export type VoicePerformance = {
  voice: string
  posts: number
  avgViews: number | null
  avgLikes: number | null
  avgReplies: number | null
}

/**
 * 말투(voice)별 평균 성과. anglePerformance 와 같은 방식이다.
 *
 * 결과 말투를 따로 보는 이유: 같은 질문글이어도 친구에게 말하듯 쓴 글과 혼잣말체 글의
 * 반응이 다를 수 있고, 어느 쪽이 이 계정에 맞는지는 실제 숫자로만 알 수 있다.
 */
export function voicePerformance(): VoicePerformance[] {
  return getDb()
    .prepare(
      `SELECT p.voice AS voice,
              COUNT(*) AS posts,
              AVG(m.views)   AS avgViews,
              AVG(m.likes)   AS avgLikes,
              AVG(m.replies) AS avgReplies
         FROM posts p
         ${LATEST_METRIC_JOIN}
        WHERE p.voice IS NOT NULL AND p.status='published'
        GROUP BY p.voice
        ORDER BY avgViews DESC`,
    )
    .all() as VoicePerformance[]
}

export type PostPerformance = {
  id: number
  text: string
  angle: string | null
  media_type: string
  permalink: string | null
  published_at: string | null
  views: number | null
  likes: number | null
  replies: number | null
}

/** 성과 상위 게시물. 조회수 기준 — 노출이 팔로워 증가의 선행 지표다. */
export function topPosts(limit = 10): PostPerformance[] {
  return getDb()
    .prepare(
      `SELECT p.id, p.text, p.angle, p.media_type, p.permalink, p.published_at,
              m.views, m.likes, m.replies
         FROM posts p
         ${LATEST_METRIC_JOIN}
        WHERE p.status='published'
        ORDER BY COALESCE(m.views, -1) DESC, p.published_at DESC
        LIMIT ?`,
    )
    .all(limit) as PostPerformance[]
}

export type HourPerformance = { hour: number; posts: number; avgViews: number | null }

/**
 * 게시 시각대별 평균 조회수 (Asia/Seoul).
 *
 * `published_at` 은 UTC 로 저장돼 있어 SQL 에서 +9시간 해서 시(hour)를 뽑는다.
 * 자동 게시 시각을 사람이 조정할 근거로 쓰는 값이라, 표본 수(posts)를 반드시 함께 준다.
 */
export function hourPerformance(): HourPerformance[] {
  return getDb()
    .prepare(
      `SELECT CAST(strftime('%H', p.published_at, '+9 hours') AS INTEGER) AS hour,
              COUNT(*) AS posts,
              AVG(m.views) AS avgViews
         FROM posts p
         ${LATEST_METRIC_JOIN}
        WHERE p.status='published' AND p.published_at IS NOT NULL
        GROUP BY hour
        ORDER BY hour`,
    )
    .all() as HourPerformance[]
}
