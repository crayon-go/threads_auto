import { getPublicationEvidence } from '@/lib/clients/threads'
import { getDb } from '@/lib/db'
import { getSettings } from '@/lib/settings'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { nowIso, parseDbTime, toIso } from '@/lib/time'

/** Recover a proven publication, never retry it. Confirmation includes visual attachment review. */
export async function recoverPublication(
  postId: number, expectedRevision: number, identifier: string, confirmed: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (confirmed !== true) return { ok: false, error: 'Threads에서 본문과 첨부가 이 글과 같은지 직접 확인해 주세요.' }
  if (!Number.isSafeInteger(postId) || postId <= 0 || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return { ok: false, error: '게시물과 버전을 확인하세요.' }
  }
  try {
    const db = getDb()
    const snapshot = () => JSON.stringify({ post: getPost(postId), media: getPostMedia(postId),
      assets: db.prepare('SELECT * FROM media_assets WHERE id IN (SELECT asset_id FROM post_media WHERE post_id=?) ORDER BY id').all(postId),
      replies: db.prepare('SELECT * FROM incoming_replies WHERE replied_post_id=? ORDER BY id').all(postId) })
    const { before, settings, expected } = db.transaction(() => ({
      before: getPost(postId), settings: getSettings({ strict: true }), expected: snapshot(),
    }))()
    if (!before || before.content_revision !== expectedRevision || before.generation_token ||
        before.status === 'publishing' || before.status === 'published' || before.threads_media_id ||
        !((before.status === 'failed' && before.publication_uncertain === 1) ||
          (before.threads_container_id && !before.container_fingerprint))) {
      return { ok: false, error: '현재 상태에서는 복구할 수 없습니다. 게시 작업이 끝난 뒤 확인 필요 상태와 최신 버전을 확인하세요.' }
    }
    const credential = { token: settings.threads_access_token, revision: settings.token_credential_revision,
      userId: settings.threads_user_id }
    const evidence = await getPublicationEvidence(identifier, credential, before.type !== 'post')
    if (evidence.ownerId !== credential.userId || evidence.text !== before.text || evidence.mediaType !== before.media_type ||
        evidence.replyToId !== before.reply_to_threads_id || (before.type !== 'post' && !before.reply_to_threads_id)) {
      return { ok: false, error: '계정, 본문, 미디어 종류 또는 답글 대상이 일치하지 않습니다. 재게시하지 말고 실제 게시물을 확인하세요.' }
    }
    const published = Date.parse(evidence.timestamp)
    const created = parseDbTime(before.created_at)?.getTime() ?? NaN
    // Queue inspection is not dispatch evidence, especially for quarantined legacy containers.
    const dispatched = before.publish_dispatched_at === null ? created : (parseDbTime(before.publish_dispatched_at)?.getTime() ?? NaN)
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(evidence.timestamp) ||
        ![published, created, dispatched].every(Number.isFinite) || published < Math.max(created, dispatched) || published > Date.now() ||
        new Date(`${evidence.timestamp.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== evidence.timestamp.slice(0, 10)) {
      return { ok: false, error: '게시 시각이 이 글의 생성·게시 요청 시각과 맞지 않습니다. 실제 게시물을 다시 확인하세요.' }
    }
    return db.transaction(() => {
      const current = getSettings({ strict: true })
      if (current.threads_access_token !== credential.token || current.token_credential_revision !== credential.revision ||
          current.threads_user_id !== credential.userId || snapshot() !== expected) {
        return { ok: false as const, error: '조회 중 글, 첨부 또는 계정 연결이 변경됐습니다. 다시 확인하세요.' }
      }
      if (db.prepare('SELECT 1 FROM posts WHERE threads_media_id=? AND id<>? LIMIT 1').get(evidence.id, postId)) {
        return { ok: false as const, error: '이 Threads 게시물은 이미 다른 글에 연결돼 있습니다.' }
      }
      const saved = db.prepare(`UPDATE posts SET status='published', threads_media_id=?, permalink=?, published_at=?,
        publication_uncertain=0, error=NULL, updated_at=? WHERE id=? AND content_revision=?`)
        .run(evidence.id, evidence.permalink, toIso(new Date(published)), nowIso(), postId, expectedRevision)
      if (saved.changes !== 1) throw new Error('Publication recovery lost its row')
      if (before.type === 'reply') db.prepare("UPDATE incoming_replies SET status='responded' WHERE replied_post_id=?").run(postId)
      // Mirror markUsed without asynchronous work or path-based legacy asset guesses.
      db.prepare(`UPDATE media_assets SET status='used', used_at=? WHERE status='reserved' AND used_by_post_id=?
        AND id IN (SELECT asset_id FROM post_media WHERE post_id=?)`).run(nowIso(), postId, postId)
      return { ok: true as const }
    }).immediate()
  } catch {
    // Do not leak API payloads, identifiers containing secrets, or SQL diagnostics.
    return { ok: false, error: '게시 증거 조회 또는 기록 저장에 실패했습니다. 계정 연결·API 대기 상태와 숫자 미디어 ID를 확인하세요. 재게시하지 마세요.' }
  }
}
