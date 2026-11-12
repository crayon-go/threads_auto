/**
 * 받은 댓글의 '스하리' 칸 — 스하리·반하리 댓글을 단 사람을 모아, 사람이 그 계정에 반하리(하트·리포스트·답글)를
 * 갔는지 챙긴다 (2026-11-12 사용자: "반하리 가야 하는 댓글만 모아서 따로 작업하고 싶다").
 *
 * 반하리는 사람마다 하는 일이라 사람별로 묶는다. 같은 사람이 스하리 댓글을 또 달면 다시 할 일로 올라온다.
 * 다른 칸(생성 대기·답변 완료 …)과 겹친다 — 답글은 지금처럼 달리고, 여기는 반하리 할 일 목록이다.
 * Threads API 로는 남의 글에 하트·리포스트를 할 수 없어(남의 글 조회도 막힘) 사람이 직접 한다.
 */
import { getDb } from '@/lib/db'
import { SQL_NOW, sqlTime } from '@/lib/time'

/** 스하리·반하리 문구 — '스하으리', '스 하 리', '반하리 부탁' 등 */
export const SHARI_PATTERN = /(스\s*하\s*으?\s*리|반\s*하\s*으?\s*리)/

export function isShariComment(text: string | null): boolean {
  return Boolean(text && SHARI_PATTERN.test(text))
}

export type ShariPerson = {
  author: string | null
  comments: { id: number; text: string; at: string; permalink: string | null; rootPostId: number | null }[]
  /** 아직 반하리를 안 간 댓글이 있으면 null. 다 갔으면 마지막으로 표시한 시각 */
  doneAt: string | null
  latestAt: string
}

/** 스하리 칸에서 볼 기간 — 오래된 품앗이는 갚을 일이 아니다 */
const LOOKBACK_DAYS = 14

export function listShariPeople(): ShariPerson[] {
  const rows = getDb().prepare(`SELECT id, author_username, text, COALESCE(timestamp, fetched_at) AS at, permalink, root_post_id, banhari_done_at
      FROM incoming_replies
     WHERE is_reply_owned_by_me=0 AND gone_at IS NULL AND text IS NOT NULL
       AND (text LIKE '%하리%' OR text LIKE '%하으리%' OR text LIKE '%하 리%')
       AND COALESCE(${sqlTime('timestamp')}, julianday(fetched_at)) >= julianday(?)
     ORDER BY COALESCE(${sqlTime('timestamp')}, julianday(fetched_at)) DESC`)
    .all(new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString()) as { id: number; author_username: string | null; text: string; at: string; permalink: string | null; root_post_id: number | null; banhari_done_at: string | null }[]
  const people = new Map<string, ShariPerson>()
  for (const r of rows) {
    if (!isShariComment(r.text)) continue
    // 비공개 계정은 누군지 몰라 묶지 않는다
    const key = r.author_username ?? `#${r.id}`
    const person = people.get(key) ?? { author: r.author_username, comments: [], doneAt: '', latestAt: r.at }
    person.comments.push({ id: r.id, text: r.text, at: r.at, permalink: r.permalink, rootPostId: r.root_post_id })
    // 한 댓글이라도 안 갔으면 할 일이다
    if (!r.banhari_done_at) person.doneAt = null
    else if (person.doneAt !== null && r.banhari_done_at > (person.doneAt ?? '')) person.doneAt = r.banhari_done_at
    people.set(key, person)
  }
  // 할 일 먼저, 그 안에서는 먼저 단 사람부터 (먼저 와 준 사람에게 먼저 간다)
  return [...people.values()].sort((a, b) =>
    Number(a.doneAt !== null) - Number(b.doneAt !== null) ||
    (a.doneAt === null ? a.latestAt.localeCompare(b.latestAt) : b.latestAt.localeCompare(a.latestAt)))
}

/** 반하리를 갔다고(또는 취소) 표시한다. 그 사람의 스하리 댓글을 한꺼번에 */
export function markBanhari(replyIds: number[], done: boolean): { ok: boolean; message: string } {
  const ids = replyIds.filter((id) => Number.isSafeInteger(id) && id > 0)
  if (!ids.length) return { ok: false, message: '댓글을 찾을 수 없습니다.' }
  const res = getDb().prepare(`UPDATE incoming_replies SET banhari_done_at=${done ? SQL_NOW : 'NULL'}
    WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids)
  if (!res.changes) return { ok: false, message: '댓글을 찾을 수 없습니다.' }
  return { ok: true, message: done ? '반하리 완료로 표시했습니다.' : '반하리 완료를 취소했습니다.' }
}

export function shariTodoCount(): number {
  return listShariPeople().filter((p) => p.doneAt === null).length
}
