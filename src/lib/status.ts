/** 게시물 상태의 표시 규칙. 색만으로 구분하지 않도록 라벨/아이콘을 함께 정의한다. */

export type PostStatus =
  | 'draft'
  | 'pending'
  | 'approved'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'rejected'

export type PostType = 'post' | 'reply' | 'self_thread'
/** 승인 큐는 둘로 나뉜다 — 내 글(게시물·이어쓰기)과 댓글에 다는 답글. */
export type QueueKind = 'post' | 'reply'
export const queueKindOf = (type: string): QueueKind => type === 'reply' ? 'reply' : 'post'
/** 승인 대기, 그리고 '바로 게시' 를 눌러 올라가기를 기다리는 글 — 다 올라갈 때까지 큐 카드에 진행이 보인다. */
export const inQueue = (p: { status: string; publish_requested_at: string | null }) =>
  ['pending', 'draft'].includes(p.status) || p.publish_requested_at !== null || p.status === 'publishing'
/** 글 하나의 기록으로 가는 링크 — 답글은 '내 답글' 메뉴, 그 밖은 '메시지' 메뉴. */
export const recordHref = (post: { id: number; type: string }) =>
  `${queueKindOf(post.type) === 'reply' ? '/my-replies' : '/posts'}?post=${post.id}#post-${post.id}`
/** 승인 대기 글 하나로 가는 링크. 답글이면 답글 승인 큐로 보낸다. */
export const queueHref = (post: { id: number; type: string }) =>
  `${queueKindOf(post.type) === 'reply' ? '/reply-queue' : '/queue'}?post=${post.id}#post-${post.id}`
export type MediaType = 'TEXT' | 'IMAGE' | 'VIDEO' | 'CAROUSEL'

export const STATUS_META: Record<
  PostStatus,
  { label: string; icon: string; cssVar: string; pulse?: boolean }
> = {
  draft: { label: '초안', icon: 'FileText', cssVar: '--status-draft' },
  pending: { label: '승인 대기', icon: 'Clock', cssVar: '--status-pending' },
  approved: { label: '승인됨', icon: 'CheckCheck', cssVar: '--status-approved' },
  publishing: { label: '게시 중', icon: 'Loader', cssVar: '--status-publishing', pulse: true },
  published: { label: '게시됨', icon: 'CheckCircle2', cssVar: '--status-published' },
  failed: { label: '실패', icon: 'XCircle', cssVar: '--status-failed' },
  rejected: { label: '거절', icon: 'Ban', cssVar: '--status-rejected' },
}

export const POST_TYPE_LABEL: Record<PostType, string> = {
  post: '게시물',
  reply: '답글',
  self_thread: '이어쓰기',
}

export const MEDIA_TYPE_LABEL: Record<MediaType, string> = {
  TEXT: '텍스트',
  IMAGE: '이미지',
  VIDEO: '비디오',
  CAROUSEL: '이미지 여러 장',
}

export const REPLY_STATUS_LABEL: Record<string, string> = {
  new: '미확인',
  drafted: '초안 생성',
  responded: '답변 완료',
  ignored: '응답 안 함',
}

/** Threads 본문 제한 500자. 이모지는 UTF-8 바이트로 계산되므로 여유를 둔다. */
export const TEXT_LIMIT = 500

/** topic_tag: 1~50자, 마침표(.)와 앰퍼샌드(&) 불가 */
export function validateTopicTag(tag: string): string | null {
  const t = tag.trim()
  if (!t) return null
  if (t.length > 50) return 'topic_tag는 50자를 넘을 수 없습니다.'
  if (t.includes('.')) return "topic_tag에 마침표(.)를 쓸 수 없습니다."
  if (t.includes('&')) return 'topic_tag에 앰퍼샌드(&)를 쓸 수 없습니다.'
  return null
}
