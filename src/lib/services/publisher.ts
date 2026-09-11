/**
 * 게시 파이프라인.
 *
 * 순서: 쿼터 확인 → (미디어면 공개 URL 발급) → 컨테이너 생성 → 30초 대기
 *       → status 폴링 → publish → 퍼머링크 저장 → 미디어 정리
 *
 * 중요한 불변조건
 * - **중복 게시 방지**: `approved → publishing` 전이를 `UPDATE ... WHERE status='approved'` 의
 *   changes===1 로 확인해 원자적 잠금을 얻는다. 잡이 겹쳐 실행돼도 두 번 게시되지 않는다.
 * - **컨테이너 재사용**: 컨테이너는 24시간 유효하다. 생성은 성공했는데 publish 가 실패하면
 *   threads_container_id 를 보존해 다음 시도에서 재사용한다 (중복 게시 방지 + 쿼터 절약).
 * - 재시도는 최대 3회. 초과하면 failed 로 두고 사람이 보게 한다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import {
  ThreadsApiError,
  createContainer,
  getContainerStatus,
  getPost as fetchPost,
  getPublishingLimit,
  publishContainer,
  type CreateContainerInput,
} from '@/lib/clients/threads'
import { hostMediaRows } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { isMockMode } from '@/lib/env'
import fs from 'node:fs/promises'
import { markUsed, releaseAssets } from '@/lib/services/media-manager'
import { blockedAttachmentReason } from '@/lib/services/media-screener'
import { getPost, getPostMedia, type PostMediaRow, type PostRow } from '@/lib/services/queue'
import { TEXT_LIMIT, validateTopicTag } from '@/lib/status'
import { SQL_NOW } from '@/lib/time'

export const MAX_ATTEMPTS = 3

/** 컨테이너 생성 후 대기 시간 — 문서 권고는 "평균 30초". */
const SETTLE_MS = 30_000
/** status 폴링 — 문서 권고는 1분에 1회, 최대 5분. */
const POLL_INTERVAL_MS = 60_000
const POLL_MAX_ATTEMPTS = 5

export type PublishOutcome =
  | { ok: true; mediaId: string; permalink: string | null }
  | { ok: false; error: string; retryable: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, isMockMode() ? Math.min(ms, 10) : ms))

/* ── 원자적 잠금 ──────────────────────────────────────────── */

/**
 * approved → publishing 전이를 원자적으로 시도한다.
 * true 를 받은 호출자만 게시를 진행한다.
 */
function claimForPublishing(postId: number): boolean {
  const res = getDb()
    .prepare(
      `UPDATE posts
          SET status = 'publishing',
              attempt_count = attempt_count + 1,
              updated_at = ${SQL_NOW}
        WHERE id = ? AND status = 'approved'`,
    )
    .run(postId)
  return res.changes === 1
}

/** 실패 처리. 재시도 여력이 있으면 approved 로 되돌려 다음 주기에 다시 잡히게 한다. */
function releaseWithError(postId: number, error: string, retryable: boolean): void {
  const row = getDb().prepare('SELECT attempt_count FROM posts WHERE id = ?').get(postId) as
    | { attempt_count: number }
    | undefined
  const attempts = row?.attempt_count ?? MAX_ATTEMPTS
  const canRetry = retryable && attempts < MAX_ATTEMPTS
  getDb()
    .prepare(
      `UPDATE posts SET status = ?, error = ?, updated_at = ${SQL_NOW} WHERE id = ?`,
    )
    .run(canRetry ? 'approved' : 'failed', error, postId)

  if (canRetry) {
    logWarn('publisher', `게시 실패 — ${attempts}/${MAX_ATTEMPTS}회, 다음 주기에 재시도합니다`, {
      postId,
      error,
    })
  } else {
    logError('publisher', `게시 실패 — 재시도를 중단합니다: ${error}`, { postId, attempts })
  }
}

/* ── 검증 ─────────────────────────────────────────────────── */

/** 게시 전 검증. API 호출을 낭비하지 않도록 여기서 먼저 걸러낸다. */
export function validateForPublish(post: PostRow, mediaCount: number): string | null {
  const len = [...post.text].length
  if (post.media_type === 'TEXT' && len === 0) return '본문이 비어 있습니다.'
  if (len > TEXT_LIMIT) return `본문이 ${len}자로 ${TEXT_LIMIT}자 제한을 넘습니다.`

  if (post.topic_tag) {
    const tagError = validateTopicTag(post.topic_tag)
    if (tagError) return tagError
  }

  if (post.link_attachment && post.media_type !== 'TEXT') {
    return '링크 첨부는 텍스트 전용 게시물에만 사용할 수 있습니다.'
  }

  if (post.media_type === 'IMAGE' && mediaCount !== 1) {
    return `이미지 게시물에는 이미지가 정확히 1개 필요합니다 (현재 ${mediaCount}개).`
  }
  if (post.media_type === 'VIDEO' && mediaCount !== 1) {
    return `비디오 게시물에는 비디오가 정확히 1개 필요합니다 (현재 ${mediaCount}개).`
  }
  if (post.media_type === 'CAROUSEL' && (mediaCount < 2 || mediaCount > 20)) {
    return `캐러셀은 미디어 2~20개가 필요합니다 (현재 ${mediaCount}개).`
  }

  if ((post.type === 'reply' || post.type === 'self_thread') && !post.reply_to_threads_id) {
    return '답글/이어쓰기 대상 게시물 ID가 없습니다.'
  }
  return null
}

/* ── 변형본 게이트 ─────────────────────────────────────────── */

/** 변형본이 없는(또는 파일이 사라진) 사진 첨부. 비디오는 변형 대상이 아니라 세지 않는다. */
async function imagesWithoutVariation(media: PostMediaRow[]): Promise<PostMediaRow[]> {
  const out: PostMediaRow[] = []
  for (const row of media) {
    if (row.kind !== 'image') continue
    const exists = row.generated_path
      ? await fs
          .access(row.generated_path)
          .then(() => true)
          .catch(() => false)
      : false
    if (!exists) out.push(row)
  }
  return out
}

/**
 * 변형본이 없는 사진의 변형을 대기열에 넣고, 사람이 읽을 사유를 돌려준다.
 * 2분마다 다시 불리므로 **새로 넣은 것이 있을 때만** 로그를 남긴다.
 */
async function holdForVariation(postId: number, rows: PostMediaRow[]): Promise<string> {
  const { enqueueVariation, isVariationQueued } = await import('@/lib/services/variation-queue')
  const db = getDb()
  let queued = 0
  let unknown = 0
  for (const row of rows) {
    const asset = db.prepare('SELECT id FROM media_assets WHERE path=?').get(row.local_path) as
      | { id: number }
      | undefined
    if (!asset) {
      unknown++
      continue
    }
    if (isVariationQueued(asset.id)) continue
    if (enqueueVariation(asset.id).ok) queued++
  }
  if (queued > 0) {
    logInfo('publisher', `변형본 없는 사진 ${queued}장을 변형 대기열에 넣고 게시를 미룹니다`, { postId })
  }
  const hint = unknown
    ? ' 일부 사진은 미디어 대장에 없어 변형을 만들 수 없습니다 — 첨부를 바꾸세요.'
    : ' 변형이 끝나면 자동으로 올라갑니다. (설정에서 이미지 변형이 꺼져 있으면 만들어지지 않습니다.)'
  return `변형본이 없는 사진 ${rows.length}장 — 원본은 올리지 않습니다.${hint}`
}

/* ── 쿼터 ─────────────────────────────────────────────────── */

/** 한도에 근접하면 게시를 미룬다. 남은 여유가 이 값 미만이면 skip. */
const QUOTA_HEADROOM = 5

async function quotaBlocked(isReply: boolean): Promise<string | null> {
  try {
    const limit = await getPublishingLimit()
    const used = isReply ? limit.replyUsage : limit.quotaUsage
    const total = isReply ? limit.replyTotal : limit.quotaTotal
    if (total - used < QUOTA_HEADROOM) {
      return `24시간 ${isReply ? '답글' : '게시'} 쿼터가 거의 소진됐습니다 (${used}/${total}). 다음 주기로 미룹니다.`
    }
    return null
  } catch (e) {
    // 쿼터 조회 실패로 게시를 막지는 않는다 — 게시 자체가 실패하면 그때 처리된다
    logWarn('publisher', '쿼터 조회에 실패해 확인 없이 진행합니다', { error: e })
    return null
  }
}

/* ── 컨테이너 ─────────────────────────────────────────────── */

/**
 * 미디어의 공개 URL을 얻는 함수.
 *
 * 기본 구현은 media-host(R2 presigned 또는 터널)다. 부팅 훅으로 주입하지 않고 직접
 * import 하는 이유: instrumentation 이 먼저 돌았는지에 게시 성공이 걸리면
 * "왜 텍스트만 올라가지" 같은 진단하기 어려운 실패가 생긴다.
 * setMediaUrlResolver 는 테스트에서 갈아끼우는 용도로만 남긴다.
 */
export type MediaUrlResolver = (
  postId: number,
) => Promise<{
  urls: { kind: 'image' | 'video'; url: string; altText?: string }[]
  keys?: string[]
  cleanup: () => Promise<void>
}>

let resolveMediaUrls: MediaUrlResolver = async (postId) => {
  const rows = getPostMedia(postId)
  return hostMediaRows(postId, rows)
}

/** 테스트에서 실제 업로드 없이 게시 흐름을 확인할 때 쓴다. */
export function setMediaUrlResolver(fn: MediaUrlResolver): void {
  resolveMediaUrls = fn
}

/**
 * Meta 에 넘긴 공개 URL(과 R2 키)을 post_media 에 기록한다.
 *
 * URL 은 두 모드 모두 기록한다 — 게시가 실패했을 때 "Meta 가 무엇을 가져가려 했는가" 는
 * 원인 파악의 출발점이고, 터널 모드는 애초에 그 확인을 위해 존재하는 모드다.
 * 키는 R2 에서만 나오며(터널은 null), 고아 객체를 사람이 찾는 데 쓴다.
 */
function recordHostedMedia(
  postId: number,
  keys: string[],
  urls: { url: string }[],
): void {
  const rows = getPostMedia(postId)
  const stmt = getDb().prepare('UPDATE post_media SET r2_key=?, r2_url=? WHERE id=?')
  getDb().transaction(() => {
    rows.forEach((row, i) => {
      const url = urls[i]?.url
      if (!url) return
      stmt.run(keys[i] ?? null, url, row.id)
    })
  })()
}

async function buildContainerInput(
  post: PostRow,
): Promise<{ input: CreateContainerInput; cleanup: () => Promise<void> }> {
  const base: CreateContainerInput = {
    media_type: post.media_type,
    text: post.text || undefined,
    topic_tag: post.topic_tag ?? undefined,
    link_attachment: post.link_attachment ?? undefined,
    reply_to_id: post.reply_to_threads_id ?? undefined,
  }

  if (post.media_type === 'TEXT') {
    return { input: base, cleanup: async () => {} }
  }

  const { urls, keys, cleanup } = await resolveMediaUrls(post.id)
  if (urls.length === 0) throw new Error('첨부할 미디어가 없습니다.')
  // presigned URL 은 6시간 뒤 만료되므로 값 자체는 디버깅용이다. 어떤 객체를 올렸는지
  // 남겨 두면 게시가 실패했을 때 R2 에 남은 고아 객체를 사람이 찾을 수 있다.
  // keys 가 비어도(터널 모드) 호출한다 — URL 기록은 두 모드 모두 필요하다.
  recordHostedMedia(post.id, keys ?? [], urls)
  if (post.media_type === 'CAROUSEL') {
    // 캐러셀은 자식 컨테이너를 먼저 만들고 부모에 묶는다
    const children: string[] = []
    for (const m of urls) {
      children.push(
        await createContainer({
          media_type: m.kind === 'video' ? 'VIDEO' : 'IMAGE',
          is_carousel_item: true,
          image_url: m.kind === 'image' ? m.url : undefined,
          video_url: m.kind === 'video' ? m.url : undefined,
          alt_text: m.altText,
        }),
      )
    }
    return { input: { ...base, children }, cleanup }
  }

  const only = urls[0]
  return {
    input: {
      ...base,
      image_url: only.kind === 'image' ? only.url : undefined,
      video_url: only.kind === 'video' ? only.url : undefined,
      alt_text: only.altText,
    },
    cleanup,
  }
}

/**
 * 컨테이너가 게시 가능한 상태가 될 때까지 기다린다.
 * @returns 'ready' | 'expired' | 에러 메시지
 */
async function waitForContainer(containerId: string): Promise<'ready' | 'expired' | string> {
  await sleep(SETTLE_MS)

  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    const { status, error_message } = await getContainerStatus(containerId)
    if (status === 'FINISHED') return 'ready'
    if (status === 'PUBLISHED') return 'ready' // 이미 게시됨 — publish 가 멱등 처리한다
    if (status === 'EXPIRED') return 'expired'
    if (status === 'ERROR') {
      // error_message 를 그대로 넘긴다 (INVALID_ASPEC_RATIO 등 원인 파악용)
      return `Threads 미디어 처리 실패: ${error_message ?? 'UNKNOWN'}`
    }
    // IN_PROGRESS
    if (i < POLL_MAX_ATTEMPTS - 1) await sleep(POLL_INTERVAL_MS)
  }
  return '미디어 처리가 5분 안에 끝나지 않았습니다. 다음 주기에 다시 확인합니다.'
}

/* ── 메인 ─────────────────────────────────────────────────── */

/**
 * 게시물 하나를 게시한다. 이미 다른 실행이 잠금을 가져갔으면 즉시 skip 한다.
 */
export async function publishPost(postId: number): Promise<PublishOutcome> {
  const before = getPost(postId)
  if (!before) return { ok: false, error: '게시물을 찾을 수 없습니다.', retryable: false }

  const media = getPostMedia(postId)
  // 규격(validateForPublish)과 별개로 내용 검사도 마지막에 한 번 더 본다.
  // 사진은 배정된 뒤에 격리될 수 있다 — 승인 큐에서 사람이 격리했거나, 다시 판정해 뒤집혔거나.
  const invalid = blockedAttachmentReason(postId) ?? validateForPublish(before, media.length)
  if (invalid) {
    getDb()
      .prepare(`UPDATE posts SET status='failed', error=?, updated_at=${SQL_NOW} WHERE id=?`)
      .run(invalid, postId)
    logError('publisher', `게시 전 검증 실패: ${invalid}`, { postId })
    return { ok: false, error: invalid, retryable: false }
  }

  // 사진은 변형본만 올린다. 원본은 어떤 경우에도 올라가지 않는다 — 운영 규칙이다.
  // 변형본이 없으면 실패로 확정하지 않고(attempt 를 쓰지 않고) 변형을 대기열에 넣은 뒤
  // 다음 주기를 기다린다. 변형이 끝나면 variation-queue 가 generated_path 를 채운다.
  const unvaried = await imagesWithoutVariation(media)
  if (unvaried.length > 0) {
    const msg = await holdForVariation(postId, unvaried)
    return { ok: false, error: msg, retryable: true }
  }

  // self_thread 도 reply_to_id 로 만들어지므로 Meta 는 답글 쿼터(1,000)로 센다.
  // 게시 쿼터(250)로 세면 하루 상한을 잘못 계산해 멀쩡한 이어쓰기를 미루게 된다.
  const blocked = await quotaBlocked(before.type === 'reply' || before.type === 'self_thread')
  if (blocked) {
    logWarn('publisher', blocked, { postId })
    return { ok: false, error: blocked, retryable: true }
  }

  if (!claimForPublishing(postId)) {
    // 다른 실행이 이미 가져갔거나 상태가 approved 가 아니다 — 정상 동작이다
    return { ok: false, error: '이미 다른 실행이 처리 중입니다.', retryable: false }
  }

  const post = getPost(postId)!
  let cleanup: () => Promise<void> = async () => {}

  try {
    // 1) 컨테이너 — 24시간 유효하므로 살아있는 것이 있으면 재사용한다
    let containerId = post.threads_container_id
    if (containerId) {
      const { status } = await getContainerStatus(containerId)
      if (status === 'EXPIRED' || status === 'ERROR') {
        logInfo('publisher', `기존 컨테이너를 폐기하고 새로 만듭니다 (${status})`, { postId })
        containerId = null
      } else {
        logInfo('publisher', '기존 컨테이너를 재사용합니다', { postId, containerId })
      }
    }

    if (!containerId) {
      const built = await buildContainerInput(post)
      cleanup = built.cleanup
      containerId = await createContainer(built.input)
      getDb()
        .prepare(
          `UPDATE posts SET threads_container_id=?, updated_at=${SQL_NOW} WHERE id=?`,
        )
        .run(containerId, postId)

      // 2) 처리 대기
      const ready = await waitForContainer(containerId)
      if (ready === 'expired') {
        getDb()
          .prepare(`UPDATE posts SET threads_container_id=NULL WHERE id=?`)
          .run(postId)
        throw new RetryableError('컨테이너가 만료됐습니다. 다음 주기에 새로 만듭니다.')
      }
      if (ready !== 'ready') throw new RetryableError(ready)
    }

    // 3) 게시
    const mediaId = await publishContainer(containerId)

    // 4) 퍼머링크 확보 — 실패해도 게시는 이미 성공이므로 삼킨다
    let permalink: string | null = null
    try {
      permalink = (await fetchPost(mediaId)).permalink ?? null
    } catch {
      logWarn('publisher', '퍼머링크 조회에 실패했습니다 (게시는 성공)', { postId, mediaId })
    }

    getDb()
      .prepare(
        `UPDATE posts
            SET status='published', threads_media_id=?, permalink=?, error=NULL,
                published_at=${SQL_NOW}, updated_at=${SQL_NOW}
          WHERE id=?`,
      )
      .run(mediaId, permalink, postId)

    logInfo('publisher', `게시 성공 (#${postId})`, { mediaId, permalink })

    // 답글이 나갔으면 원본 답글을 'responded' 로 넘긴다. 이게 없으면 reply-monitor 가
    // 같은 답글에 초안을 계속 다시 만든다. (reply-monitor 를 import 하면 content-generator →
    // sharp 까지 게시 경로에 끌려오므로 여기서는 SQL 한 줄로 끝낸다.)
    if (post.type === 'reply') {
      getDb()
        .prepare("UPDATE incoming_replies SET status='responded' WHERE replied_post_id=?")
        .run(postId)
    }

    // 5) 원본을 media/used 로 아카이브 ("1회 사용" 정책). 실패해도 게시는 끝났으므로 삼킨다.
    await markUsed(postId).catch((e) =>
      logWarn('publisher', '미디어 아카이브 실패', { postId, error: e }),
    )

    // 6) 호스팅 정리 — Meta 가 다시 가져갈 여유를 두고 지연 삭제한다
    scheduleCleanup(cleanup, postId)

    return { ok: true, mediaId, permalink }
  } catch (e) {
    const retryable =
      e instanceof RetryableError ||
      (e instanceof ThreadsApiError &&
        // 계정 차단은 우리 글에 문제가 있어서가 아니다 → failed 로 확정하면 차단이 풀린 뒤에
        // 사람이 글을 하나씩 다시 승인해야 한다. 재시도 대상으로 둔다.
        (e.isRateLimited || e.isAccessBlocked || e.status === 0 || e.status >= 500))
    const message = e instanceof Error ? e.message : String(e)
    releaseWithError(postId, message, retryable)
    // 실패 시에는 즉시 정리한다 (컨테이너를 재사용할 수 없는 경우에도 안전하다)
    if (!retryable) {
      await cleanup().catch(() => {})
      // 영구 실패면 사진을 풀어 준다 — 안 그러면 reserved 로 묶인 채 다시 못 쓴다
      releaseAssets(postId)
    }
    return { ok: false, error: message, retryable }
  }
}

class RetryableError extends Error {}

/** publish 성공 후 10분 뒤 R2 객체를 지운다. 프로세스가 죽으면 다음 정리 잡이 처리한다. */
function scheduleCleanup(cleanup: () => Promise<void>, postId: number) {
  const delay = isMockMode() ? 0 : 10 * 60_000
  setTimeout(() => {
    cleanup().catch((e) => logWarn('publisher', '미디어 정리 실패', { postId, error: e }))
  }, delay).unref?.()
}

/** 게시 대기 중인 approved 글 목록 (오래 예약된 것부터). */
export function dueForPublish(nowIso: string, limit = 5): PostRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM posts
        WHERE status = 'approved'
          AND (scheduled_at IS NULL OR scheduled_at <= ?)
          AND attempt_count < ?
        ORDER BY COALESCE(scheduled_at, created_at)
        LIMIT ?`,
    )
    .all(nowIso, MAX_ATTEMPTS, limit) as PostRow[]
}
