import type { PostRow } from './queue'

/** Batch membership is attached only after all styles of this topic are saved. */
export function topicReady(posts: Pick<PostRow, 'text' | 'generation_token' | 'publication_uncertain' | 'status' | 'candidate_ready'>[]): boolean {
  return posts.length > 0 && posts.every(post => Boolean(post.text.trim()) && !post.generation_token &&
    post.candidate_ready !== 0 && !post.publication_uncertain && !['publishing', 'published'].includes(post.status))
}
