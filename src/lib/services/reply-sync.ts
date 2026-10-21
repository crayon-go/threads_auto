import { createHash } from 'node:crypto'
import { getDb } from '@/lib/db'
import { getSettings } from '@/lib/settings'
import type { ConversationCredential } from '@/lib/clients/threads'

export const MAX_REPLY_SYNC_PAGES = 1000
export type ReplySyncRow = {
  post_id: number; media_id: string; credential_fingerprint: string; next_cursor: string | null
  seen_cursors: string; status: 'pending' | 'complete' | 'blocked'; pages_read: number; revision: number
  last_checked_at: string | null; last_completed_at: string | null; error: string | null
  scan_id: number
}

export function captureReplyCredential(): ConversationCredential {
  const settings = getSettings({ strict: true })
  return { token: settings.threads_access_token, revision: settings.token_credential_revision, userId: settings.threads_user_id }
}

/** Persist only a fingerprint, never the bearer token or provider next URL. */
export function replyCredentialFingerprint(credential: ConversationCredential): string {
  return createHash('sha256').update(JSON.stringify([credential.userId, credential.revision, credential.token])).digest('hex')
}

export function getReplySync(postId: number): ReplySyncRow | undefined {
  return getDb().prepare('SELECT * FROM reply_sync_state WHERE post_id=?').get(postId) as ReplySyncRow | undefined
}

export function replySyncBlockReason(postId: number | null): string | null {
  if (postId === null) return null
  const removed = getDb().prepare('SELECT threads_removed_at FROM posts WHERE id=?').get(postId) as { threads_removed_at: string | null } | undefined
  if (removed?.threads_removed_at) return 'Threads에서 지워진 원글입니다. 이 글의 댓글에는 답글을 달 수 없습니다.'
  const state = getReplySync(postId)
  // Existing records have no checkpoint; the first new scan installs one before requesting data.
  if (!state) return null
  const parent = getDb().prepare("SELECT threads_media_id FROM posts WHERE id=? AND type='post' AND status='published' AND publication_uncertain=0")
    .get(postId) as { threads_media_id: string } | undefined
  if (!parent || parent.threads_media_id !== state.media_id || state.credential_fingerprint !== replyCredentialFingerprint(captureReplyCredential())) {
    return '계정 또는 원글 연결이 변경됐습니다. 댓글을 다시 수집한 뒤 답글을 확인하세요.'
  }
  return state.status === 'complete' ? null : '댓글 전체 수집이 끝나지 않아 이 원글의 답글을 보류합니다. 댓글 관리에서 수집 상태를 확인하세요.'
}

export type ReplySyncView = {
  postId: number; status: ReplySyncRow['status']; pagesRead: number; revision: number
  error: string | null; lastCheckedAt: string | null
}

export function listReplySyncForView(limit = 30): ReplySyncView[] {
  return getDb().prepare(`SELECT post_id AS postId,status,pages_read AS pagesRead,revision,error,last_checked_at AS lastCheckedAt
    FROM reply_sync_state WHERE status<>'complete'
    ORDER BY CASE status WHEN 'blocked' THEN 0 ELSE 1 END,last_checked_at DESC,post_id DESC LIMIT ?`)
    .all(Math.max(1, Math.min(30, Math.trunc(limit) || 30))) as ReplySyncView[]
}

/** Reset is local-only and versioned; it neither deletes comments nor launches a read. */
export function resetReplySync(postId: number, expectedRevision: number): { ok: boolean; message: string } {
  if (!Number.isSafeInteger(postId) || postId <= 0 || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return { ok: false, message: '수집 대상과 버전을 확인하세요.' }
  }
  return getDb().transaction(() => {
    const parent = getDb().prepare("SELECT threads_media_id FROM posts WHERE id=? AND type='post' AND status='published' AND publication_uncertain=0")
      .get(postId) as { threads_media_id: string | null } | undefined
    if (!parent?.threads_media_id) return { ok: false, message: '수집할 원글의 게시 정보를 확인할 수 없습니다.' }
    const changed = getDb().prepare(`UPDATE reply_sync_state SET media_id=?,credential_fingerprint=?,next_cursor=NULL,
      seen_cursors='[]',status='pending',pages_read=0,revision=revision+1,scan_id=scan_id+1,last_checked_at=NULL,last_completed_at=NULL,error=NULL
      WHERE post_id=? AND revision=?`)
      .run(parent.threads_media_id, replyCredentialFingerprint(captureReplyCredential()), postId, expectedRevision)
    return changed.changes === 1
      ? { ok: true, message: '수집 위치를 초기화했습니다. 기존 댓글은 유지됩니다. 다음 확인 때 처음부터 수집합니다.' }
      : { ok: false, message: '수집 상태가 변경됐습니다. 화면을 새로고침하고 다시 확인하세요.' }
  }).immediate()
}
