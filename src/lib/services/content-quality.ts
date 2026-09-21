/** Lightweight review signals, not a claim that code can verify every personal experience. */
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')

export function chooseTopic(interests: string, recent: string[], random = Math.random): string | null {
  const headings = [...interests.matchAll(/^\s*-\s*(.+?)[:：]\s*$/gm)].map((match) => match[1])
  const topics = [...new Set(headings.length ? headings : interests.split(/[,\n]/))]
    .map((topic) => topic.replace(/^[-\s]+/, '').trim().slice(0, 100)).filter(Boolean)
  if (!topics.length) return null
  const scores = topics.map((topic) => {
    const words = topic.match(/[가-힣A-Za-z]{2,}/g) ?? []
    return recent.reduce((score, text) => score + (words.some((word) => normalize(text).includes(normalize(word))) ? 1 : 0), 0)
  })
  const candidates = topics.filter((_, index) => scores[index] === Math.min(...scores))
  return candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))]
}

export function reviewDraft(text: string, recent: string[], facts: string, opts: {
  needsReview?: boolean; reviewReason?: string; trimmed?: boolean
}): string[] {
  const reasons: string[] = []
  if (opts.needsReview !== false || opts.reviewReason?.trim()) reasons.push(opts.reviewReason?.trim().slice(0, 180) || '사실·사진 맥락의 확인이 필요합니다.')
  if (opts.trimmed) reasons.push('길이 제한으로 문장이 잘려 마무리 확인이 필요합니다.')
  const current = normalize(text)
  const grams = (value: string) => new Set(Array.from({ length: Math.max(0, value.length - 2) }, (_, i) => value.slice(i, i + 3)))
  const currentGrams = grams(current)
  if (recent.some((previous) => {
    const normalized = normalize(previous)
    if (current === normalized) return true
    if (Math.min(current.length, normalized.length) < 40) return false
    const other = grams(normalized)
    const common = [...currentGrams].filter((gram) => other.has(gram)).length
    return 2 * common / (currentGrams.size + other.size) >= 0.82
  })) reasons.push('최근 글과 내용·표현이 너무 비슷합니다.')

  const ends = (value: string) => value.split(/[\n.!?]+/).map(normalize).filter(Boolean)
  const lines = ends(text)
  if (recent.some((previous) => {
    const old = ends(previous)
    return (lines[0]?.length >= 12 && lines[0] === old[0]) ||
      ((lines.at(-1)?.length ?? 0) >= 12 && lines.at(-1) === old.at(-1))
  })) reasons.push('최근 글과 도입부 또는 마무리가 반복됩니다.')

  const numericClaims = (value: string) => (value.match(/\d+(?:\.\d+)?\s*(?:kg|km|%|만원|원|분|시간|회|번|년|개월|일)/gi) ?? [])
    .map((number) => number.replace(/\s/g, '').toLowerCase())
  const knownNumbers = new Set(numericClaims(facts))
  if (numericClaims(text).some((number) => !knownNumbers.has(number))) {
    reasons.push('제공된 소재에서 확인되지 않은 수치가 있습니다.')
  }
  if (/팔로우해|저장해\s*두|댓글[로에].{0,12}(남겨|알려)|여러분[~!]/.test(text)) {
    reasons.push('홍보·참여 유도 문구를 자연스럽게 다듬어 주세요.')
  }
  return [...new Set(reasons)]
}
