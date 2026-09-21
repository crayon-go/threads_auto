import { createHash, randomUUID } from 'node:crypto'
import { getDb } from '@/lib/db'
import { getPost, type PostRow, type PostMediaRow } from '@/lib/services/queue'
import { nowIso, parseDbTime, SQL_NOW } from '@/lib/time'

export const UNCERTAIN_PUBLICATION = '게시 결과를 확인할 수 없습니다. 중복 게시를 막기 위해 재시도를 중단했습니다. Threads에서 실제 게시 여부를 확인해야 합니다.'

export function mutationBlocked(post: PostRow): string | null {
  if (post.publication_uncertain) return UNCERTAIN_PUBLICATION
  if (post.status === 'published' || post.status === 'publishing') return '게시 중이거나 게시 완료된 글은 변경할 수 없습니다.'
  if (post.threads_container_id && !post.container_fingerprint) return UNCERTAIN_PUBLICATION
  if (post.generation_token) return '본문을 생성 중입니다. 완료 후 내용을 확인하고 다시 시도하세요.'
  return null
}

// Container payload identity, excluding expiring hosting URLs and workflow state.
export function contentFingerprint(post: PostRow, media: PostMediaRow[]): string {
  return createHash('sha256').update(JSON.stringify({
    text: post.text, mediaType: post.media_type, tag: post.topic_tag,
    link: post.link_attachment, replyTo: post.reply_to_threads_id,
    media: media.map((m) => [m.id, m.asset_id, m.variant_id, m.source_sha256, m.media_sha256,
      m.kind, m.local_path, m.generated_path, m.alt_text, m.position]),
  })).digest('hex')
}

export function beginGeneration(postId: number, expectedRevision?: number):
  | { ok: true; token: string; revision: number }
  | { ok: false; error: string } {
  return getDb().transaction(() => {
    const post = getPost(postId)
    if (!post) return { ok: false as const, error: '게시물을 찾을 수 없습니다.' }
    const blocked = mutationBlocked(post)
    if (blocked) return { ok: false as const, error: blocked }
    if (expectedRevision !== undefined && post.content_revision !== expectedRevision) {
      return { ok: false as const, error: '글이 변경됐습니다. 새 내용을 확인하고 다시 시도하세요.' }
    }
    const token = randomUUID()
    getDb().prepare(`UPDATE posts SET generation_token=?, generation_started_at=?,
      content_revision=content_revision+1, status=CASE WHEN status='approved' THEN 'pending' ELSE status END,
      updated_at=${SQL_NOW} WHERE id=?`).run(token, nowIso(), postId)
    return { ok: true as const, token, revision: post.content_revision + 1 }
  })()
}

export function generationIsCurrent(postId: number, token: string, revision: number): boolean {
  const post = getPost(postId)
  const started = parseDbTime(post?.generation_started_at)
  const now = Date.now()
  return Boolean(post && post.generation_token === token && post.content_revision === revision &&
    started && now >= started.getTime() && now - started.getTime() <= 30 * 60_000 &&
    !(post.threads_container_id && !post.container_fingerprint) &&
    !post.publication_uncertain && post.status !== 'published' && post.status !== 'publishing')
}

export function endGeneration(postId: number, token: string, revision: number): void {
  getDb().transaction(() => {
    // Expired leases must go through recovery, including reservation cleanup.
    if (!generationIsCurrent(postId, token, revision)) return
    getDb().prepare(`UPDATE posts SET generation_token=NULL, generation_started_at=NULL,
      updated_at=${SQL_NOW} WHERE id=? AND generation_token=? AND content_revision=?`)
      .run(postId, token, revision)
  })()
}
