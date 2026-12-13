/** Lightweight review signals, not a claim that code can verify every personal experience. */
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')

/**
 * 최근 글이 승무원 시절·퇴사 이야기에 머물러 있는지. 인물 배경이 그 이야기라 그대로 두면 그쪽으로만 모인다.
 * 최근 8개 중 2개 이상이면 이번 글은 그 소재를 막는다.
 */
const PAST = /승무원|비행|기내|유니폼|점프싯|사원증|퇴사|그만둔|회사\s*다닐/
export const mentionsPast = (text: string) => PAST.test(text)
/**
 * 바로 앞 두 글이 모두 승무원 시절 이야기면 이번에는 막는다 — 연달아 같은 소재만 나오지 않게.
 * 예전에는 최근 8개 중 2개만 돼도 막아서, 반응이 가장 좋은 승무원 소재가 거의 나오지 않았다 (2026-11-09 검토).
 */
export function dwellsOnPast(recent: string[]): boolean {
  return recent.length >= 2 && recent.slice(0, 2).every(mentionsPast)
}

const PET = '(?:강아지|강쥐|댕댕이|멍멍이|멍뭉이|고양이|냥이|냥냥이|반려견|반려묘|반려동물|애기)'
const NOT_MINE = '(?![은는이가]?\\s*아니)'
const PET_OWNERSHIP = [
  new RegExp(`(?:우리|울)\\s*(?:집\\s*)?${PET}${NOT_MINE}`),
  new RegExp(`(?:^|[^가-힣])(?:내|제|나의)\\s*${PET}${NOT_MINE}`),
  new RegExp(`${PET}\\S*\\s*(?:키운\\s*지|입양했|데려온\\s*지)`),
  /(?:산책|목욕)\s*(?:을\s*)?(?:시켰|시키고\s*(?:왔|옴))/,
  /(?<!랜선\s?)집사/,
]
export const PET_OWNERSHIP_REASON = '반려동물을 키우는 것처럼 읽히는 표현이 있습니다. 이 인물은 동물을 키우지 않습니다.'

/** Review signal only: the persona keeps no pets, so owner phrasing contradicts every varied animal photo. */
export function claimsPetOwnership(text: string): boolean {
  const flat = text.normalize('NFKC')
  return PET_OWNERSHIP.some((pattern) => pattern.test(flat))
}

const STRESSES_NOT_MINE = [
  new RegExp(`(?:남의|남\\s*집|남네|다른\\s*(?:사람|집)(?:의|네)?)\\s*(?:집\\s*)?${PET}`),
]
export const NOT_MINE_REASON = '내 동물이 아니라는 걸 굳이 밝혔습니다. "남의" 같은 말 없이 그냥 "강아지"처럼 쓰세요.'

/** Review signal only: the no-pet rule is a fact to keep, not something to announce in every draft. */
export function stressesNotMine(text: string): boolean {
  const flat = text.normalize('NFKC')
  return STRESSES_NOT_MINE.some((pattern) => pattern.test(flat))
}

/**
 * 답글은 해요체 존댓말로 (2026-12-13 대개편 사용자: 다정한 딸아빠, 반말 금지 — 11/27 의 '반말로' 를 뒤집었다).
 * 문장마다 끝 글자를 본다 — '요'·'니다'·'죠'·'까' 면 존댓말, 반말 어미 글자면 반말. 명사로 끝나는 문장("아빠 최고")은 따지지 않는다.
 */
const POLITE_END = /(?:요|니다|죠|까)$/u
/** 반말 문장이 흔히 끝나는 글자 — 해체(어·아·야·지·네·게·래·워·봐·줘·해·돼·와·더라·구나·걸), 음체(음·임·됨·함), 해라체(다) */
const BANMAL_LAST = /[어아야지네게래워봐줘해돼와라음임됨함다군나걸]$/u
export const BANMAL_REASON = '반말로 썼습니다. 답글은 해요체 존댓말로 씁니다 ("~요" 로 끝내기).'

/** 반말로 끝나는 문장이 있는가. 세 글자 미만 감탄("헉!", "와")은 따지지 않는다 */
export function usesBanmal(text: string): boolean {
  return text.normalize('NFC').split(/[.!?…~\n]+/u).some((sentence) => {
    // 문장 끝의 웃음·울음·이모지·괄호는 떼고 본다 ("그랬어ㅋㅋ" → "그랬어")
    const s = sentence.replace(/[\sㅋㅎㅠㅜ;^)(,]+$/u, '').replace(/\p{Extended_Pictographic}|\u200d|\ufe0f/gu, '').trim()
    if ([...s].length < 3 || POLITE_END.test(s)) return false
    return BANMAL_LAST.test(s)
  })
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

  // 일상 숫자(시간·거리·가격)는 지어내도 된다. 몸 수치만 본다 — "일주일에 2kg" 은 효과 보장으로 읽힌다
  const numericClaims = (value: string) => (value.match(/\d+(?:\.\d+)?\s*(?:kg|킬로|키로|%|kcal|칼로리)/gi) ?? [])
    .map((number) => number.replace(/\s/g, '').toLowerCase())
  const knownNumbers = new Set(numericClaims(facts))
  if (numericClaims(text).some((number) => !knownNumbers.has(number))) {
    reasons.push('제공된 소재에서 확인되지 않은 몸 수치(체중·체지방·칼로리)가 있습니다.')
  }
  if (/팔로우해|저장해\s*두|댓글[로에].{0,12}(남겨|알려)|여러분[~!]/.test(text)) {
    reasons.push('홍보·참여 유도 문구를 자연스럽게 다듬어 주세요.')
  }
  if (claimsPetOwnership(text)) reasons.push(PET_OWNERSHIP_REASON)
  if (stressesNotMine(text)) reasons.push(NOT_MINE_REASON)
  return [...new Set(reasons)]
}
