import { getDb } from '@/lib/db'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { nowIso } from '@/lib/time'

export function assetMutationBlocked(assetId: number): string | null {
  const row = getDb().prepare(`SELECT p.id FROM posts p JOIN media_assets a ON a.id=?
    WHERE (p.id=a.used_by_post_id OR EXISTS (SELECT 1 FROM post_media m WHERE m.post_id=p.id
      AND (m.asset_id=a.id OR (m.asset_id IS NULL AND m.local_path=a.path))))
    AND (p.generation_token IS NOT NULL OR p.status='publishing' OR p.publication_uncertain=1
      OR (p.status<>'published' AND p.threads_container_id IS NOT NULL AND p.container_fingerprint IS NULL)) LIMIT 1`).get(assetId)
  return row ? '이 사진을 사용하는 글이 처리 중이거나 게시 결과 확인이 필요합니다. 완료 전에는 변경할 수 없습니다.' : null
}

export function invalidateMediaPost(postId: number, message: string): boolean {
  return getDb().prepare(`UPDATE posts SET status=CASE WHEN status='rejected' THEN status ELSE 'pending' END,
    content_revision=content_revision+1, threads_container_id=NULL, container_fingerprint=NULL,
    publish_checked_at=NULL, error=?, updated_at=? WHERE id=? AND status NOT IN ('publishing','published')
    AND generation_token IS NULL AND publication_uncertain=0
    AND NOT (threads_container_id IS NOT NULL AND container_fingerprint IS NULL)`)
    .run(message, nowIso(), postId).changes === 1
}

/**
 * 아직 올라가지 않은 글의 첨부를 이 사진의 현재 등록 변형본으로 맞추고, 그 글은 다시 확인받게 한다.
 * 원본으로 붙어 있던 글과 예전 변형본으로 붙어 있던 글 모두 대상이다. 게시된 글은 기록이라 건드리지 않는다.
 * 호출하는 쪽의 트랜잭션 안에서 부른다.
 */
export function bindActiveVariantToPendingPosts(assetId: number): void {
  const db = getDb()
  if (assetMutationBlocked(assetId)) return
  const variant = db.prepare(`SELECT v.* FROM media_variants v JOIN media_assets a ON a.active_variant_id=v.id
    WHERE a.id=? AND a.deleted_at IS NULL AND v.asset_id=a.id AND v.source_sha256=a.source_sha256`)
    .get(assetId) as { id: number; source_sha256: string; sha256: string; path: string } | undefined
  if (!variant) return
  const targets = db.prepare(`SELECT p.id, MAX(m.variant_id IS NOT NULL) AS replaced FROM posts p
    JOIN post_media m ON m.post_id=p.id
    WHERE m.asset_id=? AND m.kind='image' AND (m.variant_id IS NULL OR m.variant_id<>?)
      AND p.status IN ('draft','pending','approved','failed') GROUP BY p.id`)
    .all(assetId, variant.id) as { id: number; replaced: number }[]
  for (const target of targets) {
    const message = target.replaced
      ? '최종 사진이 바뀌었습니다. 본문과 사진을 함께 확인하고 다시 승인하세요.'
      : '최종 사진이 준비됐습니다. 본문과 사진을 함께 확인하고 다시 승인하세요.'
    if (!invalidateMediaPost(target.id, message)) continue
    db.prepare(`UPDATE post_media SET variant_id=?, generated_path=?, source_sha256=?, media_sha256=?,
      alt_text=NULL, r2_key=NULL, r2_url=NULL WHERE post_id=? AND asset_id=? AND kind='image'
        AND (variant_id IS NULL OR variant_id<>?)`)
      .run(variant.id, variant.path, variant.source_sha256, variant.sha256, target.id, assetId, variant.id)
  }
}

/** Structural validation is synchronous; file bytes are checked by media-integrity before sending. */
export function mediaBindingError(postId: number, allowAvailable = false): string | null {
  const post = getPost(postId)
  if (!post) return '게시물을 찾을 수 없습니다.'
  const rows = getPostMedia(postId)
  if (post.media_type !== 'TEXT' && !rows.length) return '첨부 사진·영상이 없습니다. 새 글을 만들거나 첨부를 다시 선택하세요.'
  if ((post.media_type === 'TEXT' && rows.length) || (post.media_type === 'IMAGE' && (rows.length !== 1 || rows[0].kind !== 'image')) ||
      (post.media_type === 'VIDEO' && (rows.length !== 1 || rows[0].kind !== 'video')) ||
      (post.media_type === 'CAROUSEL' && (rows.length < 2 || rows.length > 20))) return '게시물 종류와 첨부 구성이 일치하지 않습니다.'
  for (const row of rows) {
    const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(row.asset_id) as
      | { id: number; kind: string; status: string; used_by_post_id: number | null; source_sha256: string | null; deleted_at: string | null; screen_state: string }
      | undefined
    if (!asset || asset.deleted_at || asset.kind !== row.kind) return '첨부 자산을 확인할 수 없습니다. 사진을 다시 선택하세요.'
    if (!['passed', 'skipped'].includes(asset.screen_state)) return '검사를 통과하지 않은 첨부가 있습니다.'
    if (!(asset.status === 'reserved' && asset.used_by_post_id === postId) && !(allowAvailable && asset.status === 'inbox' && asset.used_by_post_id === null)) {
      return '이 사진은 다른 글에 배정됐거나 이미 사용했습니다. 다른 사진을 선택하세요.'
    }
    if (!row.source_sha256 || row.source_sha256 !== asset.source_sha256 || !row.media_sha256) return '첨부 파일 내용의 확인이 필요합니다. 최종 사진으로 본문을 다시 생성하세요.'
    if (row.kind === 'image') {
      const variant = getDb().prepare('SELECT * FROM media_variants WHERE id=?').get(row.variant_id) as
        | { asset_id: number; source_sha256: string; sha256: string; path: string } | undefined
      if (!variant || variant.asset_id !== asset.id || variant.source_sha256 !== row.source_sha256 ||
          variant.sha256 !== row.media_sha256 || variant.path !== row.generated_path) return '확인된 변형본이 없습니다. 변형이 준비된 뒤 본문을 다시 확인하세요.'
    } else if (row.variant_id || row.generated_path || row.media_sha256 !== row.source_sha256) return '영상 첨부 정보가 올바르지 않습니다.'
  }
  return null
}

export function reacquirePostAssets(postId: number): string | null {
  const error = mediaBindingError(postId, true)
  if (error) return error
  for (const row of getPostMedia(postId)) {
    const changed = getDb().prepare(`UPDATE media_assets SET status='reserved', used_by_post_id=?
      WHERE id=? AND deleted_at IS NULL AND ((status='inbox' AND used_by_post_id IS NULL)
        OR (status='reserved' AND used_by_post_id=?))`).run(postId, row.asset_id, postId)
    if (changed.changes !== 1) throw new Error('사진 예약 상태가 변경됐습니다. 다시 확인하세요.')
  }
  return null
}

export function releasePostAssets(postId: number): void {
  const post = getPost(postId)
  if (post && (post.generation_token || post.status === 'published' || post.status === 'publishing' || post.publication_uncertain ||
      (post.threads_container_id && !post.container_fingerprint))) return
  getDb().prepare("UPDATE media_assets SET status='inbox', used_by_post_id=NULL WHERE used_by_post_id=? AND status='reserved'").run(postId)
}
