/**
 * 스하리 — Threads 에서 "팔로우·하트·리포스트 했어요" 라는 인사. 보통 돌려받기(반하리)를 바란다.
 * 맞팔·선팔도 같은 뜻으로 묶는다. 화면(배지·프로필 가기)과 답글 생성이 함께 쓴다.
 */
const SHARARI = /(?:스|반|맞)\s*하\s*리|맞팔|선팔/

export const isSharari = (text: string | null | undefined) => Boolean(text && SHARARI.test(text))

/** 그 사람의 Threads 프로필. 팔로우·하트·리포스트는 API 에 없어 사람이 직접 한다. */
export const threadsProfileUrl = (username: string | null | undefined) =>
  username && /^[A-Za-z0-9._]{1,30}$/.test(username) ? `https://www.threads.com/@${username}` : null
