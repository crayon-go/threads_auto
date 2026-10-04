/** 댓글 관리 화면의 대화 단계 이름과 색 — 서버 페이지와 카드(클라이언트)가 함께 쓴다. */

/** 1 댓글, 2 대댓글, 3 대대댓글 … 너무 깊으면 대대대대댓글에서 멈춘다. */
export function levelName(depth: number): string {
  return `${'대'.repeat(Math.min(Math.max(depth, 1), 5) - 1)}댓글`
}

/** 단계별 색 (globals.css). 4단계 이상은 3단계 색을 쓰고 들여쓰기로 구분한다. */
export function threadClass(depth: number): string {
  return depth <= 1 ? 'thread-l1' : depth === 2 ? 'thread-l2' : 'thread-l3'
}
