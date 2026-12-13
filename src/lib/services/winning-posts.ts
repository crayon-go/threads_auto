/**
 * 반응이 좋았던 내 글 — 다음 글을 쓸 때 참고로 보여 준다 (2026-11-09 검토: 성과가 생성에 반영되지 않았다).
 * 조회 72,000 이 나온 점프싯 글처럼 무엇이 먹혔는지(소재·첫 줄·구체성)를 모델이 보고 배우게 한다. 쿠팡글은 뺀다.
 */
import { getDb } from '@/lib/db'
import { personaSince } from '@/lib/services/persona'

export type WinningPost = { text: string; views: number; replies: number | null; theme: string | null }

export function winningPosts(limit = 4, days = 90): WinningPost[] {
  return getDb().prepare(`SELECT p.text, m.views, m.replies, p.theme FROM posts p
    JOIN (SELECT post_id, MAX(views) AS views, MAX(replies) AS replies FROM post_metrics GROUP BY post_id) m ON m.post_id=p.id
    WHERE p.type='post' AND p.kind IS NULL AND p.status='published' AND p.text<>'' AND m.views > 0
      AND julianday(p.published_at) >= julianday('now', ?) AND julianday(p.published_at) >= julianday(?)
    ORDER BY m.views DESC LIMIT ?`).all(`-${days} days`, personaSince(), limit) as WinningPost[]
}
