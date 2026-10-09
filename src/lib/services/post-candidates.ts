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
import { getDb } from '@/lib/db'
import { logInfo, logWarn } from '@/lib/activity-log'
import { ANGLES, generateNewPost, resolveMediaPlan, type MediaPlan, type PostAngle } from '@/lib/services/content-generator'
import { deleteDraft } from '@/lib/services/composer'
import { mergeDeletionRule } from '@/lib/deletion-rule-merge'
import { listUsableAssets } from '@/lib/services/media-manager'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { recordStyleChoice } from '@/lib/services/writing-styles'
import { noteDiscardedTopic } from '@/lib/services/discarded-topics'
import { inBackground } from '@/lib/services/background-work'
import { SQL_NOW } from '@/lib/time'
import { distinctTopics } from '@/lib/services/content-quality'
import { getPersona } from '@/lib/services/persona'

export const MAX_TOPICS = 10
export const STYLES_PER_TOPIC = 5
const WORKERS = 2
/** 이보다 오래 끝나지 않은 묶음은 서버가 꺼져 멈춘 것이다 */
const STALE_MINUTES = 30

const running = new Set<number>()

/** 관심사를 덜 쓴 순서로 나눌 때 보는 최근 글 (생성기가 반복 대조에 쓰는 것과 같은 범위) */
const recentPostTexts = () => (getDb().prepare(`SELECT text FROM posts WHERE type='post' AND text <> '' AND status <> 'rejected'
  AND generated_by IS NOT 'mock' ORDER BY COALESCE(published_at, created_at) DESC LIMIT 20`).all() as { text: string }[]).map((r) => r.text)

export type CandidateRequest = { topics: number; angle?: PostAngle; media: MediaPlan; extra?: string }

/** 주제마다 쓸 글의 결 — 정해 두지 않았으면 겹치지 않게 돌린다 (결이 달라야 이야기도 달라진다). */
export function topicAngles(count: number, angle?: PostAngle, random = Math.random): (PostAngle | undefined)[] {
  if (angle) return Array.from({ length: count }, () => angle)
  const keys = (Object.keys(ANGLES) as PostAngle[]).map((k) => [random(), k] as const).sort((a, b) => a[0] - b[0]).map(([, k]) => k)
  return Array.from({ length: count }, (_, i) => keys[i % keys.length])
}

/** 사진·영상 재고가 주제 수만큼 있는지. 같은 주제의 스타일들은 사진을 함께 쓰므로 주제 수로 센다. */
function stockError(req: CandidateRequest): string | null {
  if (req.media === 'auto' || req.media === 'none') return null
  const plan = resolveMediaPlan(req.media)
  const need = plan === 'video' ? req.topics : (plan as number) * req.topics
  const have = listUsableAssets(plan === 'video' ? 'video' : 'image').length
  return have < need ? `주제 ${req.topics}개에 ${plan === 'video' ? '영상' : '사진'} ${need}개가 필요한데 쓸 수 있는 것이 ${have}개뿐입니다. 주제 수를 줄이거나 첨부를 바꾸세요.` : null
}

export function requestCandidates(req: CandidateRequest): { ok: true; batchId: number } | { ok: false; error: string } {
  if (!Number.isInteger(req.topics) || req.topics < 1 || req.topics > MAX_TOPICS) return { ok: false, error: `주제는 1~${MAX_TOPICS}개까지 고를 수 있습니다.` }
  const stock = stockError(req)
  if (stock) return { ok: false, error: stock }
  const batchId = Number(getDb().prepare('INSERT INTO candidate_batches(requested) VALUES (?)').run(req.topics).lastInsertRowid)
  running.add(batchId)
  inBackground(() => runBatch(batchId, req))
  return { ok: true, batchId }
}

async function runBatch(batchId: number, req: CandidateRequest): Promise<void> {
  const db = getDb()
  const angles = topicAngles(req.topics, req.angle)
  // 주제끼리 동시에 만들어져 서로를 모른다 — 관심사를 미리 나눠 줘야 같은 이야기를 함께 고르지 않는다
  const interests = distinctTopics(getPersona().interests ?? '', recentPostTexts(), req.topics)
  let next = 0
  const worker = async () => {
    while (next < angles.length) {
      const i = next++
      const angle = angles[i]
      try {
        const r = await generateNewPost({ ...(angle ? { angle } : {}), media: req.media, extraInstruction: req.extra, forceStatus: 'pending', styleVariants: STYLES_PER_TOPIC, topic: interests[i] })
        if (r.postId) {
          // 첫 글과 형제 글 모두 이 묶음에 넣는다 (형제가 없으면 첫 글만)
          db.prepare('UPDATE posts SET candidate_batch=? WHERE id=? OR topic_group=?').run(batchId, r.postId, r.postId)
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
  try {
    await Promise.all(Array.from({ length: Math.min(WORKERS, angles.length) }, worker))
  } finally {
    db.prepare(`UPDATE candidate_batches SET finished_at=${SQL_NOW} WHERE id=?`).run(batchId)
    running.delete(batchId)
    logInfo('generator', `주제 묶음 ${batchId} 생성 끝`, { topics: req.topics })
  }
}

export type CandidateBatchView = { id: number; requested: number; made: number; failed: number; lastError: string | null; finished: boolean }

/** 화면용 — 아직 처리할 글이 남은 묶음. 서버가 꺼져 멈춘 묶음은 끝난 것으로 본다 (만든 것까지는 볼 수 있다). */
export function candidateBatches(): CandidateBatchView[] {
  const db = getDb()
  db.prepare(`UPDATE candidate_batches SET finished_at=${SQL_NOW}, last_error=COALESCE(last_error, '서버가 꺼져 일부만 만들었습니다.')
    WHERE finished_at IS NULL AND julianday(created_at) < julianday('now','-${STALE_MINUTES} minutes')`).run()
  const rows = db.prepare(`SELECT b.* FROM candidate_batches b WHERE b.finished_at IS NULL
      OR EXISTS (SELECT 1 FROM posts p WHERE p.candidate_batch=b.id) ORDER BY b.id DESC`).all() as
    { id: number; requested: number; made: number; failed: number; last_error: string | null; finished_at: string | null }[]
  return rows.map((r) => ({ id: r.id, requested: r.requested, made: r.made, failed: r.failed, lastError: r.last_error, finished: r.finished_at !== null && !running.has(r.id) }))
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
    if (members.some((id) => id !== postId && !editable(id) && getPost(id))) return { ok: false, error: '같은 주제의 다른 글이 처리 중입니다. 잠시 후 다시 시도하세요.' }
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
    if (!rest.length) noteDiscardedTopic(post)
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
        if (deleted === 0) noteDiscardedTopic(p)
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
        if (!noted.has(topic)) { noted.add(topic); noteDiscardedTopic(p) }
      }
    }
    const kept = ids.length - deleted
    const note = reason?.trim().slice(0, 300) || null
    const rule = note ? mergeDeletionRule(db, note, first?.text) : null
    return { ok: true, message: `${deleted}개를 지웠습니다.${kept ? ` ${kept}개는 처리 중이라 남겼습니다.` : ''}${rule ? (rule.merged ? " 같은 사유가 '쓰지 말 것'에 있어 합쳤습니다." : " 사유를 '쓰지 말 것'에 넣었습니다.") : ''}`,
      ...(rule ? { ruleId: rule.id, merged: rule.merged } : {}) }
  }).immediate()
}
