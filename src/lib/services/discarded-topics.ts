/**
 * 사람이 지운 AI 글의 소재. 지운 글은 DB 에서 사라져 다음 생성이 같은 소재를 또 꺼냈다 —
 * 한 줄 요약만 남겨 "이 소재는 또 쓰지 않는다" 로 넘긴다. 사유를 적지 않고 지워도 남는다.
 */
import { getDb } from '@/lib/db'

const KEEP = 200

type Discardable = { type: string; generated_by: string | null; point: string | null; text: string }

export function noteDiscardedTopic(post: Discardable | undefined): void {
  if (!post || post.type !== 'post' || post.generated_by !== 'ai') return
  const point = (post.point?.trim() || post.text.replace(/\s+/g, ' ').trim()).slice(0, 120)
  if (!point) return
  const db = getDb()
  db.prepare('INSERT INTO discarded_topics(point) VALUES (?)').run(point)
  db.prepare('DELETE FROM discarded_topics WHERE id <= (SELECT MAX(id) FROM discarded_topics) - ?').run(KEEP)
}

export function recentDiscardedTopics(limit = 20): string[] {
  return (getDb().prepare('SELECT point FROM discarded_topics ORDER BY id DESC LIMIT ?').all(limit) as { point: string }[]).map((r) => r.point)
}
