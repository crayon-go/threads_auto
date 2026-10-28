/**
 * 주제별 스타일 글 — 메시지 승인 큐에서 주제 1~10개를 고르면, 주제마다 스타일이 다른 글 5개를 만든다.
 *
 * 사용자가 정한 것:
 * - 주제끼리는 서로 다른 이야기다. 각 주제는 한 번 호출로 같은 사실을 스타일만 바꿔 5개 쓴다 (비용이 5분의 1).
 * - 스타일은 고정된 5가지가 아니다. 스타일 사전에서 섞어 고르거나 새로 만든다 (writing-styles).
 * - 한 주제에서는 하나만 올린다. 하나를 승인하면 같은 주제의 나머지는 지우고, 무엇을 골랐는지 기록한다.
 * - 사진은 주제 단위다. 첫 글이 사진을 잡고, 다른 스타일을 승인하면 사진이 그 글로 옮겨 간다.
 *   이 앱은 사진 하나를 글 하나에만 묶어 검사·게시 확인을 하므로, 나눠 쓰지 않고 '옮긴다'.
 *
 * 생성은 서버가 뒤에서 둘씩 한다 (주제 하나 30~90초). 그동안 다른 버튼을 그대로 쓴다.
 */
import { createHash } from 'node:crypto'
import { getDb } from '@/lib/db'
import { isUploadKey } from '../media/upload-rules'
import { logInfo, logWarn } from '@/lib/activity-log'
import { ANGLES, generateNewPost, resolveMediaPlan, type MediaPlan, type PostAngle } from '@/lib/services/content-generator'
import { deleteDraft } from '@/lib/services/composer'
import { mergeDeletionRule } from '@/lib/deletion-rule-merge'
import { listUsableAssets } from '@/lib/services/media-manager'
import { getPost, getPostMedia, IN_QUEUE_SQL } from '@/lib/services/queue'
import { recordStyleChoice } from '@/lib/services/writing-styles'
import { noteDiscardedTopic } from '@/lib/services/discarded-topics'
import { inBackground } from '@/lib/services/background-work'
import { SQL_NOW } from '@/lib/time'
import { planTopicBriefs } from './topic-planner'
import { assertCandidateActive, CandidateCancelledError, setCandidateStage, type CandidateStage } from './candidate-progress'
import { preserveTopicAfterStyleDeletion } from './post-feedback'
import { prepareCandidateMedia } from './candidate-media'
import { batchUsage, withAiContext, type BatchUsage } from './ai-usage'
import { mutationBlocked } from './post-safety'
import { rememberBatchPosts } from './batch-membership'
import { topicReady } from './topic-readiness'
import { recoverStuckGeneration } from './generation-recovery'

export const MAX_TOPICS = 10
export const STYLES_PER_TOPIC = 5
const WORKERS = 2
/** 이보다 오래 끝나지 않은 묶음은 서버가 꺼져 멈춘 것이다 */
const STALE_MINUTES = 30

declare global { var __threadsAutoCandidateBatches: Set<number> | undefined }
const running = globalThis.__threadsAutoCandidateBatches ??= new Set<number>()

/** 사진 첨부일 때 인물 있는 사진('person')만, 또는 인물 없는 사진('scene')만 쓴다. 생략하면 구분하지 않는다. */
export type PhotoSubject = 'person' | 'scene'
export type CandidateRequest = { topics: number; angle?: PostAngle; media: MediaPlan; subject?: PhotoSubject; extra?: string; requestKey?: string }

/** An explicit choice is respected; automatic batches are not forced into five story templates. */
export function topicAngles(count: number, angle?: PostAngle): PostAngle[] {
  return Array.from({ length: count }, () => angle ?? 'free')
}

/** 사진·영상 재고가 주제 수만큼 있는지. 같은 주제의 스타일들은 사진을 함께 쓰므로 주제 수로 센다. */
function stockError(req: CandidateRequest): string | null {
  if (req.media === 'auto' || req.media === 'none') return null
  const plan = resolveMediaPlan(req.media)
  const need = plan === 'video' ? req.topics : (plan as number) * req.topics
  const have = listUsableAssets(plan === 'video' ? 'video' : 'image')
    .filter(asset => plan === 'video' || (asset.active_variant_id !== null && (!req.subject || asset.subject === req.subject))).length
  const label = plan === 'video' ? '영상' : req.subject === 'person' ? '인물 사진' : req.subject === 'scene' ? '인물 없는 사진' : '사진'
  return have < need ? `주제 ${req.topics}개에 ${label} ${need}개가 필요한데 쓸 수 있는 것이 ${have}개뿐입니다. 주제 수를 줄이거나 첨부를 바꾸세요.` : null
}

export function requestCandidates(req: CandidateRequest): { ok: true; batchId: number; reused?: boolean } | { ok: false; error: string } {
  if (!Number.isInteger(req.topics) || req.topics < 1 || req.topics > MAX_TOPICS) return { ok: false, error: `주제는 1~${MAX_TOPICS}개까지 고를 수 있습니다.` }
  if (req.requestKey !== undefined && !isUploadKey(req.requestKey)) return { ok: false, error: '생성 요청 번호가 올바르지 않습니다. 화면을 새로고침하세요.' }
  const db = getDb()
  const key = req.requestKey ? `candidate_request:${req.requestKey}` : null
  const fingerprint = createHash('sha256').update(JSON.stringify([req.topics, req.angle ?? null, req.media, req.extra?.trim() || null, ...(req.subject ? [req.subject] : [])])).digest('hex')
  const result = db.transaction(() => {
    const saved = key ? db.prepare('SELECT value FROM work_state WHERE key=?').get(key) as { value: string } | undefined : undefined
    if (saved) {
      const receipt = JSON.parse(saved.value) as { fingerprint: string; batchId: number }
      if (receipt.fingerprint !== fingerprint) return { ok: false as const, error: '접수 여부를 확인 중인 요청의 내용이 변경됐습니다. 원래 입력으로 다시 확인하세요.' }
      if (!Number.isSafeInteger(receipt.batchId) || !db.prepare('SELECT 1 FROM candidate_batches WHERE id=?').get(receipt.batchId)) {
        return { ok: false as const, error: '이미 처리된 생성 요청의 묶음을 찾을 수 없습니다. 새 요청으로 생성하세요.' }
      }
      return { ok: true as const, batchId: receipt.batchId, reused: true }
    }
    const stock = stockError(req)
    if (stock) return { ok: false as const, error: stock }
    const batchId = Number(db.prepare('INSERT INTO candidate_batches(requested) VALUES (?)').run(req.topics).lastInsertRowid)
    if (key) db.prepare('INSERT INTO work_state(key,value) VALUES (?,?)').run(key, JSON.stringify({ fingerprint, batchId }))
    return { ok: true as const, batchId, reused: false }
  }).immediate()
  if (result.ok && !result.reused) {
    running.add(result.batchId)
    inBackground(() => withAiContext({ batchId: result.batchId }, () => runBatch(result.batchId, req)))
  }
  return result
}

async function runBatch(batchId: number, req: CandidateRequest): Promise<void> {
  try {
    const db = getDb()
    const angles = topicAngles(req.topics, req.angle)
    setCandidateStage(batchId, 'media')
    const material = await prepareCandidateMedia(req.topics, req.media, () => assertCandidateActive(batchId), req.subject)
    setCandidateStage(batchId, 'planning')
    // Plan the whole batch together so parallel writers know their distinct idea.
    const briefs = await planTopicBriefs({ count: req.topics, extra: req.extra, media: req.media,
      angle: req.angle ? ANGLES[req.angle].prompt : undefined,
      mediaContexts: material.contexts, images: material.images,
      onStage: stage => setCandidateStage(batchId, stage), assertActive: () => assertCandidateActive(batchId) })
    setCandidateStage(batchId, 'writing')
    let next = 0
    const worker = async () => {
      while (next < angles.length) {
        const claimed = db.prepare('UPDATE candidate_batches SET started_count=started_count+1 WHERE id=? AND cancel_requested_at IS NULL AND finished_at IS NULL').run(batchId)
        if (!claimed.changes) break
        const i = next++
        const angle = angles[i]
        try {
          const r = await generateNewPost({ angle, media: material.materials[i].media, plannedMedia: material.materials[i].snapshots,
            extraInstruction: req.extra, forceStatus: 'pending',
            styleVariants: STYLES_PER_TOPIC, topic: null, topicBrief: briefs[i] ?? undefined, candidateBatchId: batchId })
          if (r.postId) {
            // 첫 글과 형제 글 모두 이 묶음에 넣는다 (형제가 없으면 첫 글만)
            db.transaction(() => {
              db.prepare('UPDATE posts SET candidate_batch=?,candidate_ready=1 WHERE id=? OR topic_group=?').run(batchId, r.postId, r.postId)
              rememberBatchPosts(batchId)
            })()
          }
          if (r.ok) db.prepare('UPDATE candidate_batches SET made=made+1 WHERE id=?').run(batchId)
          else db.prepare('UPDATE candidate_batches SET failed=failed+1, last_error=? WHERE id=?').run(r.error, batchId)
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e)
          db.prepare('UPDATE candidate_batches SET failed=failed+1, last_error=? WHERE id=?').run(error, batchId)
          logWarn('generator', `주제 생성 실패 (묶음 ${batchId})`, { error })
        }
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(WORKERS, angles.length) }, worker))
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  } catch (e) {
    if (!(e instanceof CandidateCancelledError)) {
      const error = e instanceof Error ? e.message : String(e)
      getDb().prepare('UPDATE candidate_batches SET failed=MAX(failed,requested-made), last_error=? WHERE id=?').run(error, batchId)
      logWarn('generator', `주제 묶음 ${batchId} 중단`, { error })
    }
  } finally {
    try { getDb().prepare(`UPDATE candidate_batches SET finished_at=${SQL_NOW},
      cancelled_count=CASE WHEN cancel_requested_at IS NOT NULL THEN MAX(0,requested-made-failed) ELSE cancelled_count END,
      stage=CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' WHEN made=0 AND failed>0 THEN 'failed' ELSE 'completed' END WHERE id=?`).run(batchId) }
    finally { running.delete(batchId) }
    logInfo('generator', `주제 묶음 ${batchId} 생성 끝`, { topics: req.topics })
  }
}

export type CandidateBatchView = { id: number; requested: number; made: number; failed: number; lastError: string | null; finished: boolean;
  stage?: CandidateStage; started?: number; cancelled?: number; cancelRequested?: boolean; createdAt?: string; finishedAt?: string | null; usage?: BatchUsage }

/** 화면용 — 아직 처리할 글이 남은 묶음. 서버가 꺼져 멈춘 묶음은 끝난 것으로 본다 (만든 것까지는 볼 수 있다). */
export function candidateBatches(): CandidateBatchView[] {
  recoverStuckGeneration()
  const db = getDb()
  const stale = db.prepare(`SELECT id FROM candidate_batches WHERE finished_at IS NULL
    AND julianday(created_at) < julianday('now','-${STALE_MINUTES} minutes')`).all() as { id: number }[]
  const close = db.prepare(`UPDATE candidate_batches SET finished_at=${SQL_NOW}, stage=CASE WHEN cancel_requested_at IS NULL THEN 'failed' ELSE 'cancelled' END,
    failed=CASE WHEN cancel_requested_at IS NULL THEN MAX(failed,requested-made) ELSE failed END,
    cancelled_count=CASE WHEN cancel_requested_at IS NOT NULL THEN MAX(0,requested-made-failed) ELSE cancelled_count END,
    last_error=COALESCE(last_error, '서버가 꺼져 일부만 만들었습니다.') WHERE id=? AND finished_at IS NULL`)
  for (const { id } of stale) if (!running.has(id)) {
    if (close.run(id).changes) db.prepare('UPDATE posts SET candidate_ready=1 WHERE candidate_batch=? AND generation_token IS NULL').run(id)
  }
  const rows = db.prepare(`SELECT b.* FROM candidate_batches b WHERE b.finished_at IS NULL
      OR b.last_error IS NOT NULL
      OR (b.cancelled_count>0 AND b.dismissed_at IS NULL)
      OR EXISTS (SELECT 1 FROM posts p WHERE p.candidate_batch=b.id AND p.type<>'reply' AND ${IN_QUEUE_SQL}) ORDER BY b.id DESC`).all() as
    { id: number; requested: number; made: number; failed: number; last_error: string | null; finished_at: string | null;
      stage: CandidateStage; started_count: number; cancelled_count: number; cancel_requested_at: string | null; created_at: string }[]
  return rows.map((r) => ({ id: r.id, requested: r.requested, made: r.made, failed: r.failed, lastError: r.last_error, finished: r.finished_at !== null && !running.has(r.id),
    stage: r.stage, started: r.started_count, cancelled: r.cancelled_count, cancelRequested: r.cancel_requested_at !== null,
    createdAt: r.created_at, finishedAt: r.finished_at, usage: batchUsage(r.id) }))
}

/* ── 주제 안에서 고르기 ───────────────────────────────── */

const editable = (id: number) => {
  const p = getPost(id)
  return p && ['draft', 'pending'].includes(p.status) && !p.generation_token && !p.publish_requested_at && !p.threads_container_id && !p.publication_uncertain ? p : undefined
}

/** 같은 주제의 글들 (자기 자신 포함). 묶음이 없으면 자기 하나. */
function topicMembers(postId: number): number[] {
  const p = getPost(postId)
  if (!p?.topic_group) return p ? [p.id] : []
  return (getDb().prepare('SELECT id FROM posts WHERE topic_group=? ORDER BY id').all(p.topic_group) as { id: number }[]).map((r) => r.id)
}

/** 사진을 가진 글 (주제 안에서 하나다). */
const mediaHolder = (ids: number[]) => ids.find((id) => getPostMedia(id).length > 0)

/** 사진을 from 에서 to 로 옮긴다 — 첨부 줄과 사진의 주인을 함께 바꾸고 두 글의 판을 올린다. */
function moveMedia(from: number, to: number) {
  const db = getDb()
  db.prepare('UPDATE post_media SET post_id=? WHERE post_id=?').run(to, from)
  db.prepare("UPDATE media_assets SET used_by_post_id=? WHERE used_by_post_id=? AND status='reserved'").run(to, from)
  db.prepare(`UPDATE posts SET content_revision=content_revision+1, updated_at=${SQL_NOW} WHERE id IN (?, ?)`).run(from, to)
}

/** Move the group's attachment to the style being rewritten, keeping every sibling. */
export function prepareTopicRewrite(postId: number, expectedRevision: number): { ok: true; revision: number } | { ok: false; error: string } {
  return getDb().transaction(() => {
    const post = getPost(postId)
    if (!post || post.type !== 'post' || mutationBlocked(post) || post.publish_requested_at || post.content_revision !== expectedRevision) return { ok: false as const, error: '글이 변경됐거나 처리 중입니다. 최신 상태를 확인하세요.' }
    if (post.candidate_batch && !topicReady(topicMembers(postId).map(id => getPost(id)!))) return { ok: false as const, error: '이 주제의 작성이 끝난 뒤 표현을 다시 써 주세요.' }
    if (!post.topic_group) return { ok: true as const, revision: post.content_revision }
    const members = topicMembers(postId)
    if (members.some(id => !editable(id))) return { ok: false as const, error: '같은 주제의 다른 글이 처리 중입니다.' }
    const holder = mediaHolder(members)
    if (holder !== undefined && holder !== postId) moveMedia(holder, postId)
    return { ok: true as const, revision: getPost(postId)!.content_revision }
  }).immediate()
}

/**
 * 이 스타일로 정한다 — 사진이 다른 글에 있으면 이 글로 옮기고, 같은 주제의 나머지는 지운다.
 * 고른 것은 chosen, 나머지는 not_chosen 으로 기록한다. 이어서 승인·게시할 수 있게 새 판 번호를 돌려준다.
 */
export function chooseVariant(postId: number): { ok: true; revision: number; removed: number } | { ok: false; error: string } {
  const db = getDb()
  return db.transaction((): { ok: true; revision: number; removed: number } | { ok: false; error: string } => {
    const post = editable(postId)
    if (!post) return { ok: false, error: '고를 수 없는 상태입니다. 화면을 새로고침하세요.' }
    const members = topicMembers(postId)
    if (!topicReady(members.map(id => getPost(id)!))) return { ok: false, error: '이 주제의 작성이 아직 끝나지 않았습니다.' }
    if (members.some((id) => id !== postId && !editable(id) && getPost(id))) return { ok: false, error: '같은 주제의 다른 글이 처리 중입니다. 잠시 후 다시 시도하세요.' }
    if (post.candidate_batch) rememberBatchPosts(post.candidate_batch)
    const holder = mediaHolder(members)
    if (holder !== undefined && holder !== postId) moveMedia(holder, postId)
    recordStyleChoice(postId, 'chosen')
    let removed = 0
    for (const id of members) {
      if (id === postId) continue
      recordStyleChoice(id, 'not_chosen')
      const p = getPost(id)
      if (p && deleteDraft(id, p.content_revision).ok) removed++
    }
    db.prepare('UPDATE posts SET topic_group=NULL, candidate_batch=NULL WHERE id=?').run(postId)
    return { ok: true, revision: getPost(postId)!.content_revision, removed }
  }).immediate()
}

/**
 * 스타일 하나를 지운다. 사진을 가진 글이면 남은 글로 사진을 먼저 옮긴다 (주제의 마지막 글이면 사진도 풀린다).
 * 사유를 적으면 '쓰지 말 것' 에 넣는다.
 */
export function deleteVariant(postId: number, reason: string | null): { ok: boolean; message: string; ruleId?: number; merged?: boolean } {
  const db = getDb()
  return db.transaction(() => {
    const post = editable(postId)
    if (!post) return { ok: false, message: '지울 수 없는 상태입니다. 화면을 새로고침하세요.' }
    const rest = topicMembers(postId).filter((id) => id !== postId && editable(id))
    if (getPostMedia(postId).length && rest.length) moveMedia(postId, rest[0])
    recordStyleChoice(postId, 'deleted')
    // 주제의 마지막 글까지 지웠으면 그 소재는 마음에 안 든 것이다
    if (!rest.length && !preserveTopicAfterStyleDeletion(postId, post.point)) noteDiscardedTopic(post)
    const current = getPost(postId)!
    const deleted = deleteDraft(postId, current.content_revision)
    if (!deleted.ok) return { ok: false, message: deleted.error }
    // 첫 글이 지워지면 묶음 번호를 남은 첫 글로 바꾼다 (묶음 번호는 글 id 다)
    if (post.topic_group === postId && rest.length) db.prepare('UPDATE posts SET topic_group=? WHERE topic_group=?').run(rest[0], postId)
    if (rest.length === 1) db.prepare('UPDATE posts SET topic_group=NULL WHERE id=?').run(rest[0])
    const note = reason?.trim().slice(0, 300) || null
    const rule = note ? mergeDeletionRule(db, note, post.text) : null
    return { ok: true, message: `삭제했습니다.${rule ? (rule.merged ? " 같은 사유가 '쓰지 말 것'에 있어 합쳤습니다." : " 사유를 '쓰지 말 것'에 넣었습니다.") : ''}`,
      ...(rule ? { ruleId: rule.id, merged: rule.merged } : {}) }
  }).immediate()
}

/**
 * 주제 하나를 통째로 지운다 (스타일 5개 모두). 사진도 풀린다. 사유를 적으면 '쓰지 말 것' 에 한 번만 넣는다.
 * 스타일 기록은 남기지 않는다 — 주제가 마음에 안 든 것이지 스타일 탓이 아니다.
 */
export function discardTopic(topicGroup: number, reason: string | null): { ok: boolean; message: string; ruleId?: number; merged?: boolean } {
  const db = getDb()
  return db.transaction(() => {
    const rows = db.prepare('SELECT id, text FROM posts WHERE topic_group=? OR (id=? AND topic_group IS NULL) ORDER BY id').all(topicGroup, topicGroup) as { id: number; text: string }[]
    if (!rows.length) return { ok: false, message: '주제를 찾을 수 없습니다. 화면을 새로고침하세요.' }
    let deleted = 0
    for (const { id } of rows) {
      const p = editable(id)
      if (p && deleteDraft(id, p.content_revision).ok) {
        if (deleted === 0 && !preserveTopicAfterStyleDeletion(p.id, p.point)) noteDiscardedTopic(p)
        deleted++
      }
    }
    const kept = rows.length - deleted
    const note = reason?.trim().slice(0, 300) || null
    const rule = note ? mergeDeletionRule(db, note, rows.find((r) => r.text)?.text) : null
    return { ok: deleted > 0, message: `주제의 글 ${deleted}개를 지웠습니다.${kept ? ` ${kept}개는 처리 중이라 남겼습니다.` : ''}${rule ? (rule.merged ? " 같은 사유가 '쓰지 말 것'에 있어 합쳤습니다." : " 사유를 '쓰지 말 것'에 넣었습니다.") : ''}`,
      ...(rule ? { ruleId: rule.id, merged: rule.merged } : {}) }
  }).immediate()
}

/** 묶음 전체를 지운다. 사유를 적으면 '쓰지 말 것' 에 한 번만 넣는다. 스타일 기록은 남기지 않는다 (스타일 탓이 아니다). */
export function discardBatch(batchId: number, reason: string | null): { ok: boolean; message: string; ruleId?: number; merged?: boolean } {
  const db = getDb()
  return db.transaction(() => {
    const batch = db.prepare('SELECT finished_at FROM candidate_batches WHERE id=?').get(batchId) as { finished_at: string | null } | undefined
    if (!batch) return { ok: false, message: '묶음을 찾을 수 없습니다. 화면을 새로고침하세요.' }
    if (!batch.finished_at || running.has(batchId)) return { ok: false, message: '아직 만드는 중입니다. 다 만든 뒤에 삭제하세요.' }
    const first = db.prepare("SELECT text FROM posts WHERE candidate_batch=? AND text<>'' ORDER BY id LIMIT 1").get(batchId) as { text: string } | undefined
    const ids = (db.prepare('SELECT id FROM posts WHERE candidate_batch=?').all(batchId) as { id: number }[]).map((r) => r.id)
    let deleted = 0
    const noted = new Set<number>()
    for (const id of ids) {
      const p = editable(id)
      if (p && deleteDraft(id, p.content_revision).ok) {
        deleted++
        // 주제마다 한 번만 남긴다 (스타일 5개가 같은 소재다)
        const topic = p.topic_group ?? p.id
        if (!noted.has(topic)) {
          noted.add(topic)
          if (!preserveTopicAfterStyleDeletion(p.id, p.point)) noteDiscardedTopic(p)
        }
      }
    }
    const kept = ids.length - deleted
    if (!kept) db.prepare(`UPDATE candidate_batches SET last_error=NULL,dismissed_at=${SQL_NOW} WHERE id=?`).run(batchId)
    const note = reason?.trim().slice(0, 300) || null
    const rule = note ? mergeDeletionRule(db, note, first?.text) : null
    return { ok: kept === 0, message: `${deleted}개를 지웠습니다.${kept ? ` ${kept}개는 처리 중이라 남겼습니다.` : ''}${rule ? (rule.merged ? " 같은 사유가 '쓰지 말 것'에 있어 합쳤습니다." : " 사유를 '쓰지 말 것'에 넣었습니다.") : ''}`,
      ...(rule ? { ruleId: rule.id, merged: rule.merged } : {}) }
  }).immediate()
}
