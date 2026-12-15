/**
 * 글에 다는 Threads 주제 태그 (2026-12-15 사용자: "태그도 달아 봐, 유입이 될 수도 있잖아").
 *
 * Threads 는 글 하나에 주제 태그 하나만 받는다 (API topic_tag). 본문에 해시태그를 여러 개 넣는 방식은 없다.
 * 아무도 안 보는 합성어 태그가 되지 않게, 이 계정 주제에서 사람들이 많이 쓰는 흔한 낱말 목록에서만 고른다.
 * 글을 쓴 AI 가 목록에서 하나를 고르고, 목록 밖의 말을 주면 목록의 첫 낱말을 쓴다.
 */
import type { CoupangAngle } from '@/lib/coupang/angles'

/** 일상글 (딸 키우는 초보 아빠 이야기) */
export const DAILY_TAGS = ['육아', '육아일기', '초보아빠', '딸바보', '신생아', '육아소통'] as const

/** 쿠팡글 — 방향마다 */
export const COUPANG_TAGS: Record<CoupangAngle, readonly string[]> = {
  baby: ['육아템', '육아꿀템', '출산준비', '신생아용품', '육아'],
  food: ['장보기', '쿠팡추천템', '집밥', '간편식'],
  snack: ['술안주', '야식', '홈술'],
  chef: ['밀키트', '집밥', '야식'],
  deal: ['쿠팡특가', '쿠팡추천템', '오늘의특가'],
}

/** AI 가 고른 태그를 목록에 맞춘다 — # 과 공백을 떼고, 목록에 없으면 목록의 첫 낱말 */
export function chooseTopicTag(raw: string | null | undefined, allowed: readonly string[]): string {
  const t = (raw ?? '').trim().replace(/^#+/, '').replace(/\s+/g, '')
  return allowed.includes(t) ? t : allowed[0]
}

/** 프롬프트에 넣는 한 줄 */
export function topicTagRule(allowed: readonly string[]): string {
  return `글에 가장 잘 맞는 주제 태그 하나를 이 목록에서 고른다 (# 없이 그대로): ${allowed.join(', ')}`
}
