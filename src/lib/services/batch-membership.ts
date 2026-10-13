import { getDb } from '@/lib/db'

/** Keep links when selecting a style clears candidate_batch or deletes its siblings. */
export function rememberBatchPosts(batchId: number): void {
  getDb().prepare(`INSERT OR IGNORE INTO candidate_batch_posts(batch_id,post_id,topic_id)
    SELECT candidate_batch,id,COALESCE(topic_group,id) FROM posts WHERE candidate_batch=?`).run(batchId)
}
