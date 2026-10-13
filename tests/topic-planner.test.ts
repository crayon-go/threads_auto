import { beforeEach, expect, it, vi } from 'vitest'
import { planTopicBriefs } from '../src/lib/services/topic-planner'
import { topicCalendar } from '../src/lib/services/topic-context'
import { recentPostTopics } from '../src/lib/services/recent-post-topics'
import { db } from './setup'

const fake = vi.hoisted(() => ({ configured: vi.fn(), ai: vi.fn() }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: fake.configured,
  generateStructured: fake.ai, withRetry: (fn: () => unknown) => fn() }))

const ideas = [
  { subject: 'AI 답변을 기다리는 시간', premise: '빠른 도구를 쓰면서 내가 더 조급해지는 역설', approach: '짧은 혼잣말' },
  { subject: '횡단보도에서의 눈치', premise: '처음 출발하는 사람은 어떻게 정해지는지 궁금함', approach: '가벼운 관찰과 질문' },
  { subject: '설명하지 않을 자유', premise: '모든 선택에 이유를 붙여야 하는 건 아니라는 생각', approach: '차분하고 진중하게' },
]

beforeEach(() => {
  fake.configured.mockReset().mockReturnValue(true)
  fake.ai.mockReset().mockResolvedValue({ ideas })
  db.prepare('DELETE FROM personas').run()
  db.prepare("INSERT INTO personas(name,job,interests,bio,system_prompt_extra) VALUES ('Synthetic','현재 퇴사','카페,러닝','서울 거주','전문가처럼 단정하지 않기')").run()
})

it('plans and edits the entire batch with the main model without restricting it to interests', async () => {
  expect(await planTopicBriefs({ count: 3, media: 'none', at: new Date('2026-10-13T06:00:00Z') })).toEqual(ideas)
  expect(fake.ai).toHaveBeenCalledTimes(2)
  const [prompt, , , options] = fake.ai.mock.calls[0]
  expect(prompt).toContain('화요일')
  expect(prompt).toContain('한국 달력상 가을')
  expect(prompt).not.toContain('카페,러닝')
  expect(options).toMatchObject({ toolName: 'plan_post_topics' })
  expect(fake.ai.mock.calls[1][3]).toMatchObject({ toolName: 'edit_post_topics' })
})

it('includes the explicit request and angle, recent topic summaries and discarded feedback', async () => {
  db.prepare("INSERT INTO posts(type,status,text,point,generated_by) VALUES ('post','pending','글','중복을 피할 이전 소재','ai')").run()
  db.prepare("INSERT INTO deletion_rules(rule,count) VALUES ('현재 직장 생활로 쓰지 않기',1)").run()
  await planTopicBriefs({ count: 3, media: 1, extra: 'AI 도구를 쓰며 느끼는 조급함', angle: '진중한 생각' })
  const prompt = fake.ai.mock.calls[0][0] as string
  for (const text of ['AI 도구를 쓰며 느끼는 조급함', '진중한 생각', '중복을 피할 이전 소재', '현재 직장 생활로 쓰지 않기']) {
    expect(prompt).toContain(text)
  }
  expect(prompt).toContain('구체적인 사진 장면을 추측하지 않는다')
})

it.each(['count', 'premise', 'empty'])('rejects invalid or duplicated planning output: %s', async (kind) => {
  const invalid = structuredClone(ideas)
  if (kind === 'count') invalid.pop()
  if (kind === 'premise') invalid[1].premise = invalid[0].premise
  if (kind === 'empty') invalid[1].premise = ' '
  fake.ai.mockResolvedValue({ ideas: invalid })
  await expect(planTopicBriefs({ count: 3, media: 'none' })).rejects.toThrow()
  expect(fake.ai).toHaveBeenCalledTimes(kind === 'premise' ? 2 : 1)
})

it('allows multiple viewpoints on the same explicitly requested subject', async () => {
  const focused = ideas.map(idea => ({ ...idea, subject: 'AI 도구' }))
  fake.ai.mockResolvedValue({ ideas: focused })
  expect(await planTopicBriefs({ count: 3, media: 'none', extra: 'AI 도구에 관한 서로 다른 생각' })).toEqual(focused)
})

it('uses the requested distinct ideas from an oversized edit without a paid repair request', async () => {
  fake.ai.mockResolvedValueOnce({ ideas })
    .mockResolvedValueOnce({ ideas: [ideas[0], ideas[0], ideas[1], ideas[2], { ...ideas[2], premise: '여분의 다른 생각' }] })
  expect(await planTopicBriefs({ count: 3, media: 'none' })).toEqual(ideas)
  expect(fake.ai).toHaveBeenCalledTimes(2)
})

it('does not return a plan based on persona settings changed during the request', async () => {
  fake.ai.mockImplementationOnce(async () => {
    db.prepare("UPDATE personas SET job='변경된 직업'").run()
    return { ideas }
  })
  await expect(planTopicBriefs({ count: 3, media: 'none' })).rejects.toThrow('인물 설정이 바뀌었습니다')
  expect(fake.ai).toHaveBeenCalledOnce()
})

it('uses edited ideas rather than leaking the unreviewed candidate list to writers', async () => {
  const edited = ideas.map((idea, i) => ({ ...idea, subject: `편집한 새 대상 ${i}`, premise: `다른 발상 ${i}` }))
  fake.ai.mockResolvedValueOnce({ ideas }).mockResolvedValueOnce({ ideas: edited })
  expect(await planTopicBriefs({ count: 3, media: 'none' })).toEqual(edited)
  const prompt = fake.ai.mock.calls[1][0] as string
  expect(prompt).toContain(JSON.stringify(ideas))
  expect(prompt).toContain('의미로 비교')
  expect(prompt).toContain('관찰·감상에 몰렸는지')
})

it('keeps career and class narratives out of planning so they cannot become a replacement topic list', async () => {
  db.prepare('UPDATE personas SET bio=?').run('- 과거 이야기:\n과거의 특수한 비행 사건\n\n- 현재 직업:\n프리랜서를 준비함\n\n- 기본 정보:\n서울 거주. 반려동물 없음.')
  await planTopicBriefs({ count: 3, media: 'none' })
  const prompt = fake.ai.mock.calls[0][0] as string
  expect(prompt).not.toContain('프리랜서를 준비함')
  expect(prompt).not.toContain('서울 거주. 반려동물 없음.')
  expect(prompt).not.toContain('과거의 특수한 비행 사건')
})

it('rejects an edited result if persona settings changed during editing', async () => {
  fake.ai.mockResolvedValueOnce({ ideas }).mockImplementationOnce(async () => {
    db.prepare("UPDATE personas SET job='새 직업'").run()
    return { ideas }
  })
  await expect(planTopicBriefs({ count: 3, media: 'none' })).rejects.toThrow('인물 설정이 바뀌었습니다')
  expect(fake.ai).toHaveBeenCalledTimes(2)
})

it('keeps unconfigured mock generation free of planner requests', async () => {
  fake.configured.mockReturnValue(false)
  expect(await planTopicBriefs({ count: 3, media: 'none' })).toEqual([null, null, null])
  expect(fake.ai).not.toHaveBeenCalled()
})

it('orders edited topics by photo slot and sends the same image context to both planning stages', async () => {
  const selected = ideas.map((idea, i) => ({ ...idea, slot: i + 1 }))
  fake.ai.mockResolvedValueOnce({ ideas: selected }).mockResolvedValueOnce({ ideas: [selected[2], selected[0], selected[1]] })
  const images = [{ base64: 'synthetic', mediaType: 'image/png' as const }]
  const contexts = [1,2,3].map(slot => ({ slot, kind: (slot === 1 ? 'image' : 'none') as 'image' | 'none', images: slot === 1 ? [1] : [], categories: [] }))
  expect(await planTopicBriefs({ count: 3, media: 'auto', mediaContexts: contexts, images })).toEqual(ideas)
  expect(fake.ai.mock.calls.every(call => call[3].images === images)).toBe(true)
  expect(fake.ai.mock.calls[0][0]).toContain('실제 게시용 사진')
})

it('rejects edited topics that would silently reuse one photo slot and leave another unassigned', async () => {
  fake.ai.mockResolvedValue({ ideas: ideas.map(idea => ({ ...idea, slot: 1 })) })
  await expect(planTopicBriefs({ count: 3, media: 1, mediaContexts: [1,2,3].map(slot => ({ slot, kind: 'image', images: [slot], categories: [] })) })).rejects.toThrow()
})

it('stops between planning and editing when the batch is cancelled', async () => {
  let cancelled = false
  const onStage = vi.fn()
  fake.ai.mockImplementationOnce(async () => { cancelled = true; return { ideas } })
  await expect(planTopicBriefs({ count: 3, media: 'none', onStage,
    assertActive: () => { if (cancelled) throw new Error('Cancelled') },
  })).rejects.toThrow('Cancelled')
  expect(fake.ai).toHaveBeenCalledOnce()
  expect(onStage.mock.calls).toEqual([['planning']])
})

it('counts each five-style topic once and excludes the current topic during regeneration', () => {
  let last = 0
  for (let topic = 0; topic < 25; topic++) {
    let lead = 0
    for (let style = 0; style < 5; style++) {
      const id = Number(db.prepare("INSERT INTO posts(type,status,text,point,generated_by) VALUES ('post','pending',?,?,'ai')")
        .run(`Topic ${topic} style ${style}`, `Topic ${topic}`).lastInsertRowid)
      lead ||= id
      db.prepare('UPDATE posts SET topic_group=? WHERE id=?').run(lead, id)
      last = id
    }
  }
  const recent = recentPostTopics(20)
  expect(recent).toHaveLength(20)
  expect(new Set(recent.map(r => r.point)).size).toBe(20)
  expect(recent[0].point).toBe('Topic 24')
  expect(recent.at(-1)?.point).toBe('Topic 5')
  expect(recentPostTopics(20, last).some(r => r.point === 'Topic 24')).toBe(false)
})

it('uses Korean weekday and season across the UTC midnight and month boundary', () => {
  expect(topicCalendar(new Date('2026-02-28T15:00:00Z'))).toBe('2026-03-01 00:00 (일요일, 새벽, 한국 달력상 봄)')
  expect(topicCalendar(new Date('2026-12-04T13:00:00Z'))).toBe('2026-12-04 22:00 (금요일, 밤, 한국 달력상 겨울)')
})
