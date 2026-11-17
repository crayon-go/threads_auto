import { expect, it, vi } from 'vitest'

vi.mock('@/lib/media/paths', () => ({ STUDIO_DIR: '/synthetic/studio' }))
import { personaFacePrompt } from '../src/lib/media/persona-face'

it('keeps the cabin background and framing for in-flight photos, but lets other photos move a little (2026-11-18)', () => {
  for (const cat of ['crew_cabin', 'crew_lavatory']) {
    const p = personaFacePrompt(cat)
    expect(p).toContain('배경은 한 군데도 바꾸지 마세요')
    expect(p).toContain('구도와 각도도 원본 그대로')
    expect(p).not.toContain('작은 소품 일부를 비슷한 종류의 다른 것으로')
    expect(p).toContain('잔머리와 앞머리 없이')
  }
  for (const cat of ['layover_hotel', 'casual_selfie', 'crew_airport', null]) {
    const p = personaFacePrompt(cat)
    expect(p).toContain('작은 소품 일부를 비슷한 종류의 다른 것으로')
    expect(p).not.toContain('배경은 한 군데도 바꾸지 마세요')
  }
})

it('fixes the background of crew photos only when they were taken on board, and never draws a face into a body-only shot (2026-11-18)', () => {
  const group = personaFacePrompt('crew_group')
  expect(group).toContain('이 사진이 비행기 안')
  expect(group).toContain('비행기 밖이면')
  for (const cat of ['crew_cabin', 'crew_group', 'casual_selfie']) expect(personaFacePrompt(cat)).toContain('얼굴을 새로 그려 넣지 마세요')
})
