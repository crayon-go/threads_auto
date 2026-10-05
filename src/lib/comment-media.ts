/**
 * 댓글에 붙은 사진·영상. 화면(클라이언트)과 서버가 함께 쓴다.
 *
 * 사진만 단 댓글은 '본문 없음' 이 아니다 — 사람이 사진으로 말한 것이라 일반 댓글로 답한다.
 * 글도 사진도 없는 것만 본문 없음(봇 의심)이다.
 */
const MEDIA_TYPES = new Set(['IMAGE', 'VIDEO', 'CAROUSEL_ALBUM'])

export const hasCommentMedia = (mediaType: string | null | undefined) => MEDIA_TYPES.has(mediaType ?? '')

export const isBlankComment = (c: { text: string | null; media_type?: string | null }) =>
  !c.text?.trim() && !hasCommentMedia(c.media_type)

export function commentMediaLabel(mediaType: string | null | undefined): string | null {
  return mediaType === 'IMAGE' ? '사진' : mediaType === 'VIDEO' ? '영상' : mediaType === 'CAROUSEL_ALBUM' ? '사진 여러 장' : null
}
