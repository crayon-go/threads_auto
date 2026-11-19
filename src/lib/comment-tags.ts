/**
 * 스하리 — Threads 에서 "팔로우·하트·리포스트 했어요" 라는 인사. 보통 돌려받기(반하리)를 바란다.
 * 맞팔·선팔도 같은 뜻으로 묶는다. 화면(배지·프로필 가기)과 답글 생성이 함께 쓴다.
 */
const SHARARI = /(?:스|반|맞)\s*하\s*리|맞팔|선팔/

/**
 * 스하리를 일부러 비틀어 쓴 표기 (스와리·슽하링·하뤼·Su하ri…). 단속을 피하려는 표기라 계정 정지 얘기가 돈다 (2026-11-19 사용자가
 * 가져온 팁). 상대가 이렇게 써도 스하리 댓글로 보되, 내 답글에서는 따라 쓰지 않는다.
 */
const SHARARI_VARIANT = /스\s*와\s*리|슽\s*하|스\s*하\s*(?:링|뤼|릐)|(?:스|반)\s*하\s*뤼|하\s*뤼|s\s*u\s*하\s*r\s*i|수\s*하\s*리|스\s*ㅎ\s*ㄹ|ㅅ\s*ㅎ\s*ㄹ/i

export const isSharari = (text: string | null | undefined) => Boolean(text && (SHARARI.test(text) || SHARARI_VARIANT.test(text)))

/** 스하리 변형 표기가 들어 있는지 — 내 답글 검토에 쓴다 */
export const hasSharariVariant = (text: string | null | undefined) => Boolean(text && SHARARI_VARIANT.test(text))

/** 그 사람의 Threads 프로필. 팔로우·하트·리포스트는 API 에 없어 사람이 직접 한다. */
export const threadsProfileUrl = (username: string | null | undefined) =>
  username && /^[A-Za-z0-9._]{1,30}$/.test(username) ? `https://www.threads.com/@${username}` : null
