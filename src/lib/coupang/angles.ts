/** 쿠팡글 방향 (2026-12-13 대개편) — 화면(클라이언트)에서도 쓰니 서버 모듈을 가져오지 않는다 */
export const COUPANG_ANGLES = ['baby', 'food', 'snack', 'chef', 'deal'] as const
export type CoupangAngle = (typeof COUPANG_ANGLES)[number]

export const ANGLE_LABELS: Record<CoupangAngle, string> = {
  baby: '육아·산모',
  food: '식품',
  snack: '술안주',
  chef: '셰프·맛집 밀키트',
  deal: '오늘 특가',
}
