/**
 * 게시 파이프라인.
 *
 * 순서: 쿼터 확인 → (미디어면 공개 URL 발급) → 컨테이너 생성 → 30초 대기
 *       → status 폴링 → publish → 퍼머링크 저장 → 미디어 정리
 *
 * 중요한 불변조건
 * - **중복 게시 방지**: `approved → publishing` 전이를 `UPDATE ... WHERE status='approved'` 의
 *   changes===1 로 확인해 원자적 잠금을 얻는다. 잡이 겹쳐 실행돼도 두 번 게시되지 않는다.
 * - 컨테이너는 내용이 같고 이전 게시가 명확히 거절된 경우에만 재사용한다.
 * - 게시 응답 유실·5xx·성공 ID 누락은 확인 필요 상태로 보존하고 자동 재게시하지 않는다.
 * - 재시도는 최대 3회. 초과하면 failed 로 두고 사람이 보게 한다.
 */
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import {
  ReplyTargetDeniedError,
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
import { markUsed } from '@/lib/services/media-manager'
import { releasePostAssets } from '@/lib/services/media-bindings'
import { blockedAttachmentReason } from '@/lib/services/media-screener'
import { getPost, getPostMedia, type PostMediaRow, type PostRow } from '@/lib/services/queue'
import { TEXT_LIMIT, validateTopicTag } from '@/lib/status'
import { SQL_NOW, nowIso, parseDbTime, sqlTime } from '@/lib/time'
import { contentFingerprint, mutationBlocked, UNCERTAIN_PUBLICATION } from '@/lib/services/post-safety'
import { apiPause } from '@/lib/api-block'
import { getSettings } from '@/lib/settings'
import { publicationGate, type PublicationGate } from '@/lib/services/publication-policy'
import { MediaIntegrityError, verifyPostMedia } from '@/lib/services/media-integrity'
import { replySyncBlockReason } from '@/lib/services/reply-sync'
import { cancelReplyDrafts, replyPublishBlockReason } from '@/lib/services/reply-safety'

export const MAX_ATTEMPTS = 3

/** 컨테이너 생성 후 대기 시간 — 문서 권고는 "평균 30초". */
const SETTLE_MS = 30_000
/** status 폴링 — 문서 권고는 1분에 1회, 최대 5분. */
const POLL_INTERVAL_MS = 60_000
const POLL_MAX_ATTEMPTS = 5

export type PublishOutcome =
  | { ok: true; mediaId: string; permalink: string | null; warning?: string }
  | { ok: false; error: string; retryable: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, isMockMode() ? Math.min(ms, 10) : ms))

/* ── 원자적 잠금 ──────────────────────────────────────────── */

/**
 * approved → publishing 전이를 원자적으로 시도한다.
 * true 를 받은 호출자만 게시를 진행한다.
 */
function claimForPublishing(postId: number, revision: number, fingerprint: string, manual: boolean): boolean | PublicationGate {
  return getDb().transaction(() => {
    const current = getPost(postId)
    if (!current || current.status !== 'approved' || current.content_revision !== revision ||
        current.generation_token || current.publication_uncertain) return false
    if (contentFingerprint(current, getPostMedia(postId)) !== fingerprint) {
      getDb().prepare(`UPDATE posts SET status='pending', content_revision=content_revision+1,
        threads_container_id=NULL, container_fingerprint=NULL, error=?, updated_at=${SQL_NOW}
        WHERE id=? AND status='approved' AND content_revision=? AND generation_token IS NULL AND publication_uncertain=0`)
        .run('게시 준비 중 내용이 변경됐습니다. 새 내용을 확인하고 다시 승인하세요.', postId, revision)
      return false
    }
    const gate = replyCollectionWait(current) ?? publicationGate(current, undefined, { manual })
    if (gate) return gate
    const res = getDb()
      .prepare(
        `UPDATE posts
          SET status = 'publishing',
              attempt_count = attempt_count + 1,
              updated_at = ${SQL_NOW}
        WHERE id = ? AND content_revision=? AND status = 'approved'
          AND generation_token IS NULL AND publication_uncertain=0`,
      )
      .run(postId, revision)
    return res.changes === 1
  }).immediate()
}

function replyCollectionWait(post: PostRow): PublicationGate | null {
  const reason = post.type === 'reply' ? replySyncBlockReason(post.parent_post_id) : null
  return reason ? { kind: 'wait', message: reason } : null
}

function deferPublication(post: PostRow, gate: PublicationGate, claimed = false): PublishOutcome {
  const changed = getDb().prepare(`UPDATE posts SET error=@message,
    status=CASE WHEN @review THEN 'pending' ELSE 'approved' END,
    content_revision=content_revision+@review,
    attempt_count=MAX(0,attempt_count-@claimed), updated_at=@now
    WHERE id=@id AND content_revision=@revision AND status=@status
      AND generation_token IS NULL AND publication_uncertain=0`)
    .run({ id: post.id, revision: post.content_revision, message: gate.message,
      review: gate.kind === 'review' ? 1 : 0, claimed: claimed ? 1 : 0,
      status: claimed ? 'publishing' : 'approved', now: nowIso() })
  if (changed.changes !== 1) {
    const current = getPost(post.id)
    return { ok: false, retryable: false,
      error: current ? mutationBlocked(current) ?? '글 상태가 변경됐습니다. 현재 내용을 다시 확인하세요.' : '게시물을 찾을 수 없습니다.' }
  }
  // 사유가 바뀔 때만 남긴다 — 2분마다 같은 사유를 쌓지 않게 숫자(남은 분 등)는 빼고 비교한다.
  // 예전엔 남기지 않아, 밤새 묶인 글(#546)의 사유를 다음 날 알 수 없었다.
  const sameReason = (a: string | null) => (a ?? '').replace(/\d+/g, '#')
  if (sameReason(post.error) !== sameReason(gate.message)) {
    logInfo('publisher', `#${post.id} 게시를 미룹니다: ${gate.message}`, { postId: post.id, kind: gate.kind })
  }
  return { ok: false, error: gate.message, retryable: gate.kind === 'wait' }
}

/** 실패 처리. 재시도 여력이 있으면 approved 로 되돌려 다음 주기에 다시 잡히게 한다. */
function releaseWithError(postId: number, error: string, retryable: boolean): boolean {
  return getDb().transaction(() => {
  const row = getDb().prepare('SELECT attempt_count FROM posts WHERE id = ?').get(postId) as
    | { attempt_count: number }
    | undefined
  const attempts = row?.attempt_count ?? MAX_ATTEMPTS
  const canRetry = retryable && attempts < MAX_ATTEMPTS
  const changed = getDb()
    .prepare(
      `UPDATE posts SET status = ?, error = ?, updated_at = ${SQL_NOW}
        WHERE id = ? AND status='publishing' AND publication_uncertain=0`,
    )
    .run(canRetry ? 'approved' : 'failed', error, postId)
  if (changed.changes !== 1) return false
  if (!canRetry) {
    // Cleanup may overlap an explicit reapproval: media must be hosted into a fresh container next time.
    getDb().prepare("UPDATE posts SET threads_container_id=NULL,container_fingerprint=NULL WHERE id=? AND media_type<>'TEXT'").run(postId)
    releasePostAssets(postId)
  }

  if (canRetry) {
    logWarn('publisher', `게시 실패 — ${attempts}/${MAX_ATTEMPTS}회, 다음 주기에 재시도합니다`, {
      postId,
      error,
    })
  } else {
    logError('publisher', `게시 실패 — 재시도를 중단합니다: ${error}`, { postId, attempts })
  }
  return canRetry
  }).immediate()
}

/* ── 검증 ─────────────────────────────────────────────────── */

/** 게시 전 검증. API 호출을 낭비하지 않도록 여기서 먼저 걸러낸다. */
export function validateForPublish(post: PostRow, mediaCount: number): string | null {
  if (post.generated_by === 'mock') return '목업 문장은 게시할 수 없습니다. 직접 수정하거나 실제 문장을 생성하세요.'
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
    logWarn('publisher', '할당량을 확인하지 못해 게시를 보류합니다', { error: e })
    return e instanceof Error ? e.message : '할당량을 확인하지 못해 게시를 보류합니다.'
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

function recordHostedKeys(postId: number, keys: string[]): void {
  if (keys.length === 0) return
  const stmt = getDb().prepare(`INSERT INTO post_hosted_objects (object_key, post_id, created_at)
    VALUES (?, ?, ?) ON CONFLICT(object_key) DO NOTHING`)
  for (const key of keys) {
    if (key) stmt.run(key, postId, nowIso())
  }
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
    recordHostedKeys(postId, keys)
    rows.forEach((row, i) => {
      const url = urls[i]?.url
      if (!url) return
      stmt.run(keys[i] ?? null, url, row.id)
    })
  }).immediate()
}

async function buildContainerInput(
  post: PostRow,
  registerCleanup: (cleanup: () => Promise<void>) => void,
): Promise<CreateContainerInput> {
  const base: CreateContainerInput = {
    media_type: post.media_type,
    text: post.text || undefined,
    topic_tag: post.topic_tag ?? undefined,
    link_attachment: post.link_attachment ?? undefined,
    reply_to_id: post.reply_to_threads_id ?? undefined,
  }

  if (post.media_type === 'TEXT') {
    return base
  }

  const { urls, keys, cleanup } = await resolveMediaUrls(post.id)
  let registered = false
  registerCleanup(async () => { if (registered) await cleanup() })
  try {
    if (urls.length === 0) throw new Error('첨부할 미디어가 없습니다.')
    // Commit the durable key history and current bindings before any container can reference them.
    recordHostedMedia(post.id, keys ?? [], urls)
    registered = true
  } catch (error) {
    // This fresh batch has never reached Meta; do not retain untracked uploads on a DB retry.
    await cleanup().catch((cleanupError) => logWarn('publisher', 'Unregistered media cleanup failed', { postId: post.id, error: cleanupError }))
    throw error
  }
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
    return { ...base, children }
  }

  const only = urls[0]
  return {
    ...base,
    image_url: only.kind === 'image' ? only.url : undefined,
    video_url: only.kind === 'video' ? only.url : undefined,
    alt_text: only.altText,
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
    if (status === 'PUBLISHED') throw new UncertainPublicationError(UNCERTAIN_PUBLICATION)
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
/** `manual` — 사람이 버튼으로 올린다. 게시 가능 시간을 보지 않는다 (publicationGate 참고). */
export async function publishPost(postId: number, expectedRevision?: number, opts: { manual?: boolean } = {}): Promise<PublishOutcome> {
  const manual = opts.manual === true
  const before = getPost(postId)
  if (!before) return { ok: false, error: '게시물을 찾을 수 없습니다.', retryable: false }
  if (before.status === 'approved' && before.threads_container_id && !before.container_fingerprint && !before.generation_token) {
    getDb().prepare(`UPDATE posts SET status='failed', publication_uncertain=1, error=?, updated_at=${SQL_NOW}
      WHERE id=? AND status='approved' AND content_revision=?`).run(UNCERTAIN_PUBLICATION, postId, before.content_revision)
    return { ok: false, error: UNCERTAIN_PUBLICATION, retryable: false }
  }
  const locked = mutationBlocked(before)
  if (locked) return { ok: false, error: locked, retryable: false }
  if (before.status !== 'approved') return { ok: false, error: '승인된 글만 게시할 수 있습니다.', retryable: false }
  if (expectedRevision !== undefined && before.content_revision !== expectedRevision) {
    return { ok: false, error: '글이 변경됐습니다. 새 내용을 확인하고 다시 승인하세요.', retryable: false }
  }
  const pause = apiPause('publish')
  if (pause) return { ok: false, error: pause.message, retryable: true }
  const credentials = getSettings()
  const credentialChanged = () => {
    const current = getSettings()
    return current.token_revision !== credentials.token_revision ||
      current.threads_access_token !== credentials.threads_access_token || current.threads_user_id !== credentials.threads_user_id
  }

  const media = getPostMedia(postId)
  const fingerprint = contentFingerprint(before, media)
  // 규격(validateForPublish)과 별개로 내용 검사도 마지막에 한 번 더 본다.
  // 사진은 배정된 뒤에 격리될 수 있다 — 승인 큐에서 사람이 격리했거나, 다시 판정해 뒤집혔거나.
  const invalid = blockedAttachmentReason(postId) ?? validateForPublish(before, media.length)
  if (invalid) {
    getDb()
      .prepare(`UPDATE posts SET status='failed', error=?, updated_at=${SQL_NOW}
        WHERE id=? AND status='approved' AND content_revision=? AND generation_token IS NULL AND publication_uncertain=0`)
      .run(invalid, postId, before.content_revision)
    logError('publisher', `게시 전 검증 실패: ${invalid}`, { postId })
    return { ok: false, error: invalid, retryable: false }
  }
  const replyBlocked = replyPublishBlockReason(before, { checkCollection: false })
  if (replyBlocked) {
    cancelReplyDrafts(before.reply_to_threads_id!, replyBlocked, before.id)
    return { ok: false, error: replyBlocked, retryable: false }
  }
  const gate = replyCollectionWait(before) ?? publicationGate(before, undefined, { manual })
  if (gate) return deferPublication(before, gate)

  // 사진은 변형본만 올린다. 원본은 어떤 경우에도 올라가지 않는다 — 운영 규칙이다.
  // 변형본이 없으면 실패로 확정하지 않고(attempt 를 쓰지 않고) 변형을 대기열에 넣은 뒤
  // 다음 주기를 기다린다. 변형이 끝나면 variation-queue 가 generated_path 를 채운다.
  const unvaried = await imagesWithoutVariation(media)
  if (unvaried.length > 0) {
    const msg = await holdForVariation(postId, unvaried)
    return { ok: false, error: msg, retryable: true }
  }
  try {
    await verifyPostMedia(postId)
  } catch (error) {
    return deferPublication(before, { kind: error instanceof MediaIntegrityError && error.code === 'busy' ? 'wait' : 'review',
      message: error instanceof Error ? error.message : '첨부 파일의 재확인이 필요합니다.' })
  }

  // self_thread 도 reply_to_id 로 만들어지므로 Meta 는 답글 쿼터(1,000)로 센다.
  // 게시 쿼터(250)로 세면 하루 상한을 잘못 계산해 멀쩡한 이어쓰기를 미루게 된다.
  const blocked = await quotaBlocked(before.type === 'reply' || before.type === 'self_thread')
  if (blocked) {
    logWarn('publisher', blocked, { postId })
    return { ok: false, error: blocked, retryable: true }
  }
  if (credentialChanged()) {
    getDb().prepare(`UPDATE posts SET status='pending', content_revision=content_revision+1,
      error='게시 준비 중 계정 연결이 변경됐습니다. 다시 확인하고 승인하세요.'
      WHERE id=? AND status='approved' AND content_revision=?`).run(postId, before.content_revision)
    return { ok: false, error: '계정 연결이 변경됐습니다. 다시 확인하고 승인하세요.', retryable: false }
  }

  let claim: boolean | PublicationGate
  try {
    claim = claimForPublishing(postId, before.content_revision, fingerprint, manual)
  } catch (error) {
    if (databaseBusy(error)) return { ok: false, error: '다른 작업이 데이터를 처리 중입니다. 잠시 후 다시 확인합니다.', retryable: true }
    throw error
  }
  if (typeof claim === 'object') return deferPublication(before, claim)
  if (!claim) {
    // 다른 실행이 이미 가져갔거나 상태가 approved 가 아니다 — 정상 동작이다
    return { ok: false, error: '글이 변경됐거나 다른 작업이 처리 중입니다. 내용을 다시 확인하세요.', retryable: false }
  }

  const post = getPost(postId)!
  const cleanups: (() => Promise<void>)[] = []
  const cleanup = async () => { await Promise.all(cleanups.map((fn) => fn())) }
  let publishRequested = false
  let mediaId: string

  try {
    // Preserve legacy bindings before overwrite, and recover every earlier batch across restarts.
    const retainedKeys = getDb().transaction(() => {
      recordHostedKeys(postId, getPostMedia(postId).map((row) => row.r2_key)
        .filter((key): key is string => Boolean(key)))
      return (getDb().prepare('SELECT object_key FROM post_hosted_objects WHERE post_id=?').all(postId) as
        { object_key: string }[]).map((row) => row.object_key)
    }).immediate()
    cleanups.push(async () => {
      if (retainedKeys.length === 0) return
      const { deleteObject } = await import('@/lib/clients/r2')
      await Promise.all(retainedKeys.map((key) => deleteObject(key)))
      // Keep history: deleteObject logs and swallows failures, so it cannot confirm deletion.
    })
    // 1) 컨테이너 — 24시간 유효하므로 살아있는 것이 있으면 재사용한다
    let containerId = post.threads_container_id
    if (containerId) {
      const { status } = await getContainerStatus(containerId)
      if (status === 'PUBLISHED') throw new UncertainPublicationError(UNCERTAIN_PUBLICATION)
      if (status === 'EXPIRED' || status === 'ERROR' || post.container_fingerprint !== fingerprint) {
        logInfo('publisher', `기존 컨테이너를 폐기하고 새로 만듭니다 (${status})`, { postId })
        containerId = null
        getDb().prepare('UPDATE posts SET threads_container_id=NULL, container_fingerprint=NULL WHERE id=? AND publication_uncertain=0').run(postId)
      } else {
        logInfo('publisher', '기존 컨테이너를 재사용합니다', { postId, containerId })
        if (status !== 'FINISHED') {
          const ready = await waitForContainer(containerId)
          if (ready !== 'ready') throw new RetryableError(ready)
        }
      }
    }

    if (!containerId) {
      const input = await buildContainerInput(post, (fn) => { cleanups.push(fn) })
      containerId = await createContainer(input, { replyTarget: post.type === 'reply' })
      getDb()
        .prepare(
          `UPDATE posts SET threads_container_id=?, container_fingerprint=?, updated_at=${SQL_NOW}
            WHERE id=? AND status='publishing' AND content_revision=? AND publication_uncertain=0`,
        )
        .run(containerId, fingerprint, postId, post.content_revision)

      // 2) 처리 대기
      const ready = await waitForContainer(containerId)
      if (ready === 'expired') {
        getDb()
          .prepare(`UPDATE posts SET threads_container_id=NULL, container_fingerprint=NULL WHERE id=? AND publication_uncertain=0`)
          .run(postId)
        throw new RetryableError('컨테이너가 만료됐습니다. 다음 주기에 새로 만듭니다.')
      }
      if (ready !== 'ready') throw new RetryableError(ready)
    }

    // Re-read bytes after remote preparation; changed files must not use an old container.
    await verifyPostMedia(postId)
    // Persist uncertainty BEFORE sending; a crash or lost response must never auto-republish.
    const claimed = getDb().transaction(() => {
      const current = getPost(postId)
      if (current?.publication_uncertain) throw new UncertainPublicationError(UNCERTAIN_PUBLICATION)
      if (current?.status !== 'publishing' || current.content_revision !== post.content_revision || current.generation_token) throw new ContentChangedError()
      if (!current || credentialChanged() || contentFingerprint(current, getPostMedia(postId)) !== fingerprint) throw new ContentChangedError()
      const replyBlocked = replyPublishBlockReason(current, { checkCollection: false })
      if (replyBlocked) throw new ReplyCancelledError(replyBlocked)
      const gate = replyCollectionWait(current) ?? publicationGate(current, undefined, { manual })
      if (gate) throw new PublicationDeferred(gate)
      return getDb().prepare(`UPDATE posts SET publication_uncertain=1, updated_at=@now, publish_dispatched_at=@now
        WHERE id=@id AND status='publishing' AND content_revision=@revision AND generation_token IS NULL
          AND publication_uncertain=0 AND threads_container_id=@container AND container_fingerprint=@fingerprint`)
        .run({ id: postId, revision: post.content_revision, container: containerId, fingerprint, now: nowIso() }).changes === 1
    }).immediate()
    if (!claimed) throw new ContentChangedError()
    publishRequested = true
    mediaId = await publishContainer(containerId)
    if (typeof mediaId !== 'string' || !mediaId.trim()) throw new UncertainPublicationError(UNCERTAIN_PUBLICATION)

    // Save the known success ID before enrichment, logging or media housekeeping.
    const saveSuccess = () => {
      const saved = getDb().prepare(`UPDATE posts
            SET status='published', threads_media_id=?, publication_uncertain=0, error=NULL,
                  published_at=?, updated_at=?
          WHERE id=? AND threads_container_id=? AND container_fingerprint=? AND publication_uncertain=1`)
        .run(mediaId, nowIso(), nowIso(), postId, containerId, fingerprint)
      if (saved.changes !== 1) throw new Error('Confirmed publication could not be saved')
    }
    try {
      saveSuccess()
    } catch {
      // Retry only the local write, NEVER the already successful remote publication.
      try {
        saveSuccess()
      } catch {
        console.error('[publisher] Remote publication confirmed; local persistence failed', { postId, mediaId, containerId })
        return { ok: true, mediaId, permalink: null,
          warning: `Threads 게시에는 성공했지만 기록 저장에 실패했습니다 (게시 ID: ${mediaId}). 재게시하지 말고 기록을 복구해야 합니다.` }
      }
    }
  } catch (e) {
    if (e instanceof ReplyCancelledError && !publishRequested) {
      cancelReplyDrafts(post.reply_to_threads_id!, e.message, post.id)
      return { ok: false, error: e.message, retryable: false }
    }
    if (e instanceof MediaIntegrityError && !publishRequested) {
      return deferPublication(post, { kind: e.code === 'busy' ? 'wait' : 'review', message: e.message }, true)
    }
    if (e instanceof PublicationDeferred) return deferPublication(post, e.gate, true)
    if (e instanceof ReplyTargetDeniedError && !publishRequested && post.reply_to_threads_id) {
      // 이 댓글에만 답할 수 없다. 게시 전체는 멈추지 않고, 이 댓글에는 다시 답하지 않는다.
      const reason = `이 댓글에는 답글을 달 수 없다는 응답을 받았습니다: ${e.message}`
      cancelReplyDrafts(post.reply_to_threads_id, reason)
      getDb().prepare(`UPDATE incoming_replies SET status='ignored', skip_reason=NULL, declined_at=${SQL_NOW}, decline_reason=?
        WHERE threads_reply_id=? AND status IN ('new','drafted')`).run(reason, post.reply_to_threads_id)
      logWarn('publisher', `답글 #${postId} 취소 — 대상 댓글에 답할 권한이 없습니다`, { postId })
      return { ok: false, error: reason, retryable: false }
    }
    // Only a definite API rejection proves that a publish request did not succeed.
    const rejected = publishRequested && e instanceof ThreadsApiError &&
      (e.requestSent === false || (e.status >= 400 && e.status < 500))
    if (e instanceof UncertainPublicationError || (publishRequested && !rejected)) {
      getDb().prepare(`UPDATE posts SET status='failed', publication_uncertain=1, error=?, updated_at=${SQL_NOW}
        WHERE id=? AND status <> 'published'`).run(UNCERTAIN_PUBLICATION, postId)
      logError('publisher', UNCERTAIN_PUBLICATION, { postId })
      return { ok: false, error: UNCERTAIN_PUBLICATION, retryable: false }
    }
    if (rejected) getDb().prepare("UPDATE posts SET publication_uncertain=0 WHERE id=? AND status='publishing'").run(postId)
    if (rejected && post.type === 'reply') {
      const reason = replyPublishBlockReason(post, { checkCollection: false })
      if (reason) {
        cancelReplyDrafts(post.reply_to_threads_id!, reason, postId)
        return { ok: false, error: reason, retryable: false }
      }
    }
    if (e instanceof ThreadsApiError && (e.requestSent === false || e.isAuthError || e.isRateLimited || e.isAccessBlocked || e.isPermissionError)) {
      // Account availability is not a failed content attempt. Keep the draft and its media.
      getDb().prepare(`UPDATE posts SET status='approved', attempt_count=MAX(0,attempt_count-1), error=?, updated_at=${SQL_NOW}
        WHERE id=? AND status='publishing' AND publication_uncertain=0`).run(e.message, postId)
      return { ok: false, error: e.message, retryable: true }
    }
    if (e instanceof ContentChangedError) {
      const message = '게시 준비 중 글이나 첨부가 변경됐습니다. 새 내용을 확인하고 다시 승인하세요.'
      getDb().prepare(`UPDATE posts SET status='pending', content_revision=content_revision+1, error=?,
        threads_container_id=NULL, container_fingerprint=NULL, updated_at=${SQL_NOW}
        WHERE id=? AND status='publishing' AND publication_uncertain=0`).run(message, postId)
      return { ok: false, error: message, retryable: false }
    }
    const retryable =
      e instanceof RetryableError || databaseBusy(e) ||
      (e instanceof ThreadsApiError &&
        // 계정 차단은 우리 글에 문제가 있어서가 아니다 → failed 로 확정하면 차단이 풀린 뒤에
        // 사람이 글을 하나씩 다시 승인해야 한다. 재시도 대상으로 둔다.
        (e.isRateLimited || e.isAccessBlocked || e.status === 0 || e.status >= 500))
    const message = e instanceof Error ? e.message : String(e)
    const scheduledRetry = releaseWithError(postId, message, retryable)
    // 실패 시에는 즉시 정리한다 (컨테이너를 재사용할 수 없는 경우에도 안전하다)
    if (!scheduledRetry && getPost(postId)?.status === 'failed' && !getPost(postId)?.publication_uncertain) {
      await cleanup().catch(() => {})
      // Asset release already committed with the failed state, before asynchronous cleanup.
    }
    return { ok: false, error: message, retryable: scheduledRetry }
  }

  let permalink: string | null = null
  try {
    permalink = (await fetchPost(mediaId)).permalink ?? null
    getDb().prepare("UPDATE posts SET permalink=? WHERE id=? AND status='published'").run(permalink, postId)
  } catch {
    logWarn('publisher', '퍼머링크 조회에 실패했습니다 (게시는 성공)', { postId, mediaId })
  }
  try {
    if (post.type === 'reply') getDb().prepare("UPDATE incoming_replies SET status='responded' WHERE replied_post_id=?").run(postId)
    await markUsed(postId)
    scheduleCleanup(cleanup, postId)
    logInfo('publisher', `게시 성공 (#${postId})`, { mediaId, permalink })
  } catch {
    logWarn('publisher', '게시는 성공했지만 후속 정리를 완료하지 못했습니다', { postId, mediaId })
  }
  // 쿠팡글은 올라간 즉시 대가성 문구 + 링크 이어쓰기를 단다. 실패해도 게시 주기마다 다시 챙긴다
  if (post.kind === 'coupang') {
    await (await import('@/lib/coupang/posts')).ensureCoupangLinks()
      .catch(() => logWarn('publisher', '쿠팡 링크 이어쓰기를 바로 만들지 못했습니다 — 다음 게시 주기에 다시 만듭니다', { postId }))
  }
  return { ok: true, mediaId, permalink }
}

class RetryableError extends Error {}
class UncertainPublicationError extends Error {}
class ContentChangedError extends Error {}
class ReplyCancelledError extends Error {}
class PublicationDeferred extends Error {
  constructor(readonly gate: PublicationGate) { super(gate.message) }
}

function databaseBusy(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string' && /^SQLITE_(BUSY|LOCKED)/.test(error.code)
}

/** publish 성공 후 10분 뒤 R2 객체를 지운다. 프로세스가 죽으면 다음 정리 잡이 처리한다. */
function scheduleCleanup(cleanup: () => Promise<void>, postId: number) {
  const delay = isMockMode() ? 0 : 10 * 60_000
  setTimeout(() => {
    cleanup().catch((e) => logWarn('publisher', '미디어 정리 실패', { postId, error: e }))
  }, delay).unref?.()
}

/** 미확인 글을 먼저, 확인한 글은 오래 확인한 순서로 순환한다. 미래 예약은 제외한다. */
export function dueForPublish(nowIso: string, limit = 5): PostRow[] {
  const now = parseDbTime(nowIso)
  if (!now) throw new Error('게시 조회 기준 시각이 올바르지 않습니다.')
  return getDb()
    .prepare(
      `SELECT * FROM posts
        WHERE status = 'approved'
          AND generation_token IS NULL AND publication_uncertain=0
          -- 게시 대기열에 있는 글은 대기열이 간격을 지켜 올린다 — 스케줄러가 앞질러 올리지 않게
          AND publish_requested_at IS NULL
          -- Invalid schedules must reach the publication review gate, not disappear from the queue.
          AND (scheduled_at IS NULL OR ${sqlTime('scheduled_at')} IS NULL OR ${sqlTime('scheduled_at')} <= julianday(?))
          AND attempt_count < ?
        ORDER BY publish_checked_at IS NOT NULL, ${sqlTime('publish_checked_at')},
          CASE WHEN scheduled_at IS NULL THEN ${sqlTime('created_at')} ELSE ${sqlTime('scheduled_at')} END, id
        LIMIT ?`,
    )
    .all(now.toISOString(), MAX_ATTEMPTS, limit) as PostRow[]
}
