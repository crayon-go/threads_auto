/**
 * 인물 사진은 페르소나의 고정 얼굴로 바꿔 쓴다 (2026-09-27 사용자 확정: 기준 얼굴 5번).
 *
 * 9/27~10/10 에는 이 변환을 앱 밖 스크립트로 한 번 돌렸을 뿐 앱에는 들어가지 않았다. 그래서 자동 변형·AI 티 재생성이
 * "얼굴은 절대 바꾸지 마세요" 프롬프트로 원본 사람의 얼굴을 그대로 남겼고, 바꿔 둔 36장 중 29장도 원래 얼굴로 덮였다
 * (2026-11-17 점검). 이제 인물 사진의 모든 새 변형은 원본 + 기준 얼굴 3장을 함께 보내 얼굴만 바꾼다.
 */
import path from 'node:path'
import { STUDIO_DIR } from '@/lib/media/paths'

/** 정면 두 장 + 폰으로 반쯤 가린 얼굴 한 장. 순서대로 대상 사진 뒤에 붙인다 */
export const PERSONA_FACE_REFS = ['face5-ref-a.png', 'face5-ref-b.png', 'face5-ref-hair.png']
  .map((name) => path.join(STUDIO_DIR, 'persona', name))

/** 승무복 차림으로 보는 카테고리 — 머리를 단정하게 넘긴다 */
const UNIFORM_CATEGORIES = new Set(['crew_cabin', 'crew_lavatory', 'crew_airport', 'crew_group', 'uniform_mirror', 'uniform_portrait', 'stewardess'])

export function personaFacePrompt(category: string | null): string {
  const uniform = category ? UNIFORM_CATEGORIES.has(category) : false
  return [
    '첫 번째 이미지가 고칠 사진입니다. 두 번째부터 네 번째 이미지는 모두 같은 한 사람의 얼굴 기준 사진입니다.',
    '첫 번째 사진 속 주인공의 얼굴을 기준 사진의 그 사람 얼굴로 바꾸세요. 얼굴형, 눈, 코, 입, 눈썹, 피부톤이 기준 사진과 같은 사람으로 보여야 합니다.',
    '기준 사진의 옷, 배경, 조명, 표정, 머리 모양은 가져오지 마세요. 얼굴의 생김새만 가져옵니다.',
    '',
    '바꾸지 말 것:',
    '- 옷, 승무원 사원증·명찰, 캐리어·가방, 시계, 폰과 폰 케이스, 액세서리',
    '- 체형, 손과 손가락, 자세 (자세는 아주 살짝만 달라져도 됩니다)',
    '- 얼굴이 가려진 정도: 폰, 손, 마스크, 머리카락, 각도로 가려진 부분은 그대로 가려 둡니다. 가려진 얼굴을 드러내지 마세요.',
    '- 표정과 시선 방향',
    '- 사진 속 다른 사람. 주인공만 바꿉니다.',
    '',
    '바꿔도 되는 것:',
    '- 배경의 장식품, 액자, 작은 소품 일부를 비슷한 종류의 다른 것으로',
    '- 구도와 각도를 아주 조금',
    '',
    uniform
      ? '머리: 승무원 복장이므로 잔머리와 앞머리 없이 전부 뒤로 넘겨 단정하게 묶은 머리로 하세요.'
      : '머리: 원본의 머리 길이와 스타일을 따르되 기준 사진의 머리색에 맞추세요.',
    '사원증이나 명찰에 작은 증명사진이 있으면 알아볼 수 없을 만큼 흐리게 두세요.',
  ].join('\n')
}
