/**
 * 글에 알아서 붙일 수 있는 사진인가 — 인물 사진은 쓰지 않는다 (2026-12-13 사용자).
 * 남아 있는 인물없음 사진은 올린 날짜와 상관없이 쓴다.
 */
export function freshScene(asset: { subject: string | null }): boolean {
  return asset.subject !== 'person'
}
