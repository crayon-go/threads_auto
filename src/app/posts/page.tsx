import { PostHistory } from './post-history'
import { UsedImages } from './used-images'

export const dynamic = 'force-dynamic'

/** '메시지' — 내가 올리는 글과 이어쓰기. 댓글에 단 답글은 '내 답글' 메뉴(/my-replies)에 있다. */
export default async function PostsPage({ searchParams }: { searchParams: Promise<{ post?: string | string[]; status?: string | string[]; view?: string | string[]; page?: string | string[] }> }) {
  const query = await searchParams
  if (query.view === 'images') {
    const page = typeof query.page === 'string' && /^\d{1,6}$/.test(query.page) ? Math.max(1, Number(query.page)) : 1
    return <UsedImages page={page} />
  }
  return PostHistory({ kind: 'post', query })
}
