import { expect, it } from 'vitest'
import { cautionRule } from '../src/lib/services/reply-monitor'

// 2026-11-18 사용자: 'ai...' 는 누가 봐도 AI 의심이다. 실제로 사진 글에 달렸던 댓글들
it('treats bare or suspicious "AI" comments as identity doubts', () => {
  for (const text of ['ai...', 'Ai', 'AI?', 'ai…', '왜케 ai같아?', 'Ai 사진인뎅...', '꽃 AI 사진 아냐..?', 'Ai티 너무 나!!',
    'Ai....다들 구분을 잘 못하시네요.....', 'ㅠㅠ이사람 ai로 다만드는데 ?? 리플리증후군……. 다 가짜같음', 'ai 꽃  ㅠ',
    'AI사진이라 아쉽네. 예쁜꽃 자랑해주지', '요즘 라넌큘러스가 있어? AI 사진 아니야?', 'Ai 극혐', '이거 ai']) {
    expect(cautionRule(text), text).toBe('사진·정체 의심')
  }
})

it('leaves people talking about their own AI work alone', () => {
  for (const text of ['Yuan 반가워~ 3종세트 고마워 🙌 AI로 음악 만든다니 신기하다!', '안녕?! 반가워~🥰 Ai로 음악 만들고 있는 "Yuan" 이라고 해~😁',
    '요즘 AI 같은 거 배우는 중이에요', 'ai 공부하는 대학생입니다 반가워요']) {
    expect(cautionRule(text), text).toBeNull()
  }
})
