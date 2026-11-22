/**
 * 격리 사유에서 부연 설명을 뺀다 (2026-11-23 사용자: "'다시 만들어도..' 어쩌고는 빼고 짧고 핵심 사유만").
 * 예전에 저장된 "AI 티(글자) — 다시 만들어도 글자는 대부분 다시 뭉개져 바로 격리했습니다: X" 같은 문구도 화면에서는 "AI 티(글자): X" 로 보인다.
 * "AI 티(글자)" 로 시작하는 것은 그대로 둔다 — 격리 메뉴가 그걸로 글자만 뭉개진 것을 가른다.
 */
const REASON_PADDING = [
  /^AI 티\(글자\) — 다시 만들어도 글자는 대부분 다시 뭉개져 바로 격리했습니다:\s*/,
  /^AI 티 — 원본에서 한 번 다시 만드는 중:\s*/,
  /^AI 티 — 원본에서 다시 만들어도 남아 격리했습니다:\s*/,
  /^AI 티 — 원본에서 다시 만들지 못해 격리했습니다:\s*/,
  /^AI 티 — 다시 만들 수 없어 격리했습니다(?: \([^)]*\))?:\s*/,
]
export function shortScreenReason(reason: string | null | undefined): string | null {
  if (!reason) return reason ?? null
  const text = reason.trim()
  for (const pad of REASON_PADDING) {
    if (pad.test(text)) return `${text.startsWith('AI 티(글자)') ? 'AI 티(글자)' : 'AI 티'}: ${text.replace(pad, '').trim()}`
  }
  return text
}
