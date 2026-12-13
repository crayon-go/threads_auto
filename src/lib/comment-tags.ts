/**
 * 맞팔 인사 — Threads 에서 "팔로우·하트 했어요, 돌려주세요" 라는 인사 (스하리·반하리·맞팔·선팔).
 * Threads 전체에서 쓰는 말이다. 화면(배지·프로필 가기)과 답글 차례(replyTurn)가 함께 쓴다.
 */
const FOLLOW_GREETING = /(?:스|반|맞)\s*하\s*리|맞팔|선팔/

export const isFollowGreeting = (text: string | null | undefined) => Boolean(text && FOLLOW_GREETING.test(text))

/** 그 사람의 Threads 프로필. 팔로우·하트·리포스트는 API 에 없어 사람이 직접 한다. */
export const threadsProfileUrl = (username: string | null | undefined) =>
  username && /^[A-Za-z0-9._]{1,30}$/.test(username) ? `https://www.threads.com/@${username}` : null
