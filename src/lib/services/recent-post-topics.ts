import { getDb } from '@/lib/db'
import { personaSince } from '@/lib/services/persona'
import { sqlTime } from '@/lib/time'

/** One representative per topic: five writing styles are not five different ideas. */
export function recentPostTopics(limit = 30, excludePostId = -1): { text: string; point: string | null }[] {
  return getDb().prepare(`WITH ranked AS (
    SELECT text,point,COALESCE(${sqlTime('published_at')},${sqlTime('created_at')}) AS activity,id,
      ROW_NUMBER() OVER (PARTITION BY COALESCE(topic_group,id) ORDER BY id) AS member
    FROM posts WHERE type='post' AND kind IS NULL AND text<>'' AND status<>'rejected' AND generated_by IS NOT 'mock'
      AND julianday(created_at) >= julianday(@since)
      AND COALESCE(topic_group,id) <> COALESCE((SELECT COALESCE(topic_group,id) FROM posts WHERE id=@exclude),@exclude)
  ) SELECT text,point FROM ranked WHERE member=1 ORDER BY activity DESC,id DESC LIMIT @limit`)
    .all({ limit, exclude: excludePostId, since: personaSince() }) as { text: string; point: string | null }[]
}
