import { PostHistory } from '../posts/post-history'

export const dynamic = 'force-dynamic'

/** '내 답글' — 댓글에 단 내 답글의 게시 현황. 받은 댓글을 챙기는 곳은 '댓글 관리'(/replies)다. */
export default async function MyRepliesPage({ searchParams }: { searchParams: Promise<{ post?: string | string[]; status?: string | string[]; page?: string | string[] }> }) {
  return PostHistory({ kind: 'reply', query: await searchParams })
}
