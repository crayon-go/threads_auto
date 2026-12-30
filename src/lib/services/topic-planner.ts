import { z } from 'zod'
import { generateStructured, isClaudeConfigured, withRetry } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { logWarn } from '@/lib/activity-log'
import { getPersona } from '@/lib/services/persona'
import { recentPostTopics, recentScenes } from './recent-post-topics'
import { recentDiscardedTopics } from './discarded-topics'
import { topicCalendar, type TopicBrief } from './topic-context'
import type { ImageInput } from '@/lib/clients/claude'
import type { TopicMediaContext } from './candidate-media'

/** Creative planning and semantic editing use the main model before parallel writing. */
export async function planTopicBriefs(opts: {
  count: number; extra?: string; angle?: string; media: string | number; at?: Date;
  onStage?: (stage: 'planning' | 'editing') => void; assertActive?: () => void
  mediaContexts?: TopicMediaContext[]; images?: ImageInput[]
}): Promise<(TopicBrief | null)[]> {
  if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 10) throw new Error('주제 기획은 1~10개까지 가능합니다.')
  opts.assertActive?.()
  if (!isClaudeConfigured()) return Array.from({ length: opts.count }, () => null)
  const persona = getPersona()
  // 쿠팡글의 point 는 상품명이라 장면을 알 수 없다 — 본문으로 넣는다 (2026-12-30)
  const recent = [...recentPostTopics(40).map(p => (p.point || p.text).slice(0, 180)), ...recentScenes(-1, { kind: 'coupang' })]
  const rules = (getDb().prepare('SELECT rule FROM deletion_rules ORDER BY count DESC,id DESC LIMIT 20').all() as { rule: string }[]).map(r => r.rule)
  // Live evaluation showed even a short current-career summary anchors ideas to
  // classes/freelancing. The writer applies the full persona to the chosen idea.
  const profile = { age: persona.age }
  const hasMediaSlots = Boolean(opts.mediaContexts?.length)
  const context = { person: profile, request: opts.extra ?? null, attachment: opts.media,
    recentTopics: recent, discardedTopics: recentDiscardedTopics(10), avoid: rules,
    ...(hasMediaSlots ? { mediaSlots: opts.mediaContexts } : {}) }
  const assertPersona = () => {
    if (JSON.stringify(getPersona()) !== JSON.stringify(persona)) throw new Error('주제 기획 중 인물 설정이 바뀌었습니다. 새 설정으로 다시 요청하세요.')
  }
  const candidateCount = Math.min(20, opts.count * 2)
  const resultSchema = z.object({ ideas: z.array(z.object({
    subject: z.string().trim().min(1).max(100),
    premise: z.string().trim().min(1).max(240),
    approach: z.string().trim().min(1).max(180),
    slot: z.number().int().min(1).max(opts.count).optional(),
  })).min(opts.count).max(40) })
  const schema = (count: number) => ({ type: 'object' as const, properties: { ideas: { type: 'array', minItems: count, maxItems: count,
    items: { type: 'object', properties: {
      subject: { type: 'string', description: '구체적인 소재. 고정 카테고리 이름이 아님' },
      premise: { type: 'string', description: '그 소재에서 이번에 할 말. 경험·미경험·가정·상상·관찰·궁금증 모두 가능' },
      approach: { type: 'string', description: '이 소재에 어울리는 표현 방식·온도·길이. 매번 다른 형식을 강요하지 않음' },
      ...(hasMediaSlots ? { slot: { type: 'integer', minimum: 1, maximum: opts.count, description: '이 소재에 배정된 mediaSlots의 번호' } } : {}),
    }, required: ['subject', 'premise', 'approach', ...(hasMediaSlots ? ['slot'] : [])] } } }, required: ['ideas'] })
  const prompt = [
    `Threads에 쓸 소재 후보 ${candidateCount}개를 기획한다. 다음 편집 단계에서 ${opts.count}개를 고른다. 본문은 아직 쓰지 않는다.`,
    `게시 기준: ${topicCalendar(opts.at ?? new Date())}`,
    '한 사람이 며칠에 걸쳐 올릴 법한 서로 다른 할 말을 찾는다. 고정 카테고리 목록이나 관심사 순회가 아니다.',
    '대상뿐 아니라 말하려는 논점과 발상 자체를 바꾼다. 물건 이름만 바꾼 관찰이나 같은 농담 구조는 다양성이 아니다.',
    '실제 경험, 미경험, 해봤을 법한 사건, 가정, 상상을 모두 허용한다. 상상임을 매번 해명하지 않는다.',
    '기획 단계에서는 인물의 경력·관심사 목록을 소재로 공급하지 않는다. 본문 작성자가 전체 인물 설정과 맞춘다. 사용자가 직접 지정한 인물 경험은 예외다.',
    '개인의 살림·일·공부를 기록하는 글에만 몰리지 않는다. 세상에 대한 호기심이나 의견, 언어와 문화, 기술에 대한 생각, 비현실적인 전제도 자연스럽게 탐색한다. 이 나열을 고정 주제표로 사용하지 않는다.',
    '관찰·감상만으로 목록을 채우지 않는다. 마음속 논쟁, 엉뚱한 전제, 의견, 발견, 가벼운 말, 진중한 고민처럼 생각의 출발과 온도를 넓힌다. 이것도 채워야 할 할당표는 아니다.',
    '모든 글에 공감·교훈·정보·사건·반전이 필요하지 않다. 짧은 한마디부터 생각을 펼치는 글까지 허용한다.',
    '날짜·계절은 관련 있을 때만 활용한다. 현재 날씨·뉴스·최신 기능을 조사한 정보는 없다. 실존 제품의 성능·효능 수치를 보증하지 않는다.',
    hasMediaSlots ? '첨부 이미지는 실제 게시용 사진이다. mediaSlots의 images는 이미지의 1부터 시작하는 순서다. 슬롯별로 그 사진에 어울리는 후보를 만들고 slot 번호를 반환한다. 영상 슬롯은 내용을 볼 수 없으니 장면을 추측하지 않는다.'
      : '사진은 아직 보지 않았다. 구체적인 사진 장면을 추측하지 않는다. 본문 작성자가 실제 첨부와 맞춰 조정한다.',
    '사용자 제공 소재는 우선한다. 지정된 대상이 같아도 실질적으로 다른 논점이면 가능하다.',
    opts.angle ? `사용자가 정한 글의 결: ${opts.angle}` : '글의 결은 자유다.',
    '참고 데이터 (JSON):', JSON.stringify(context),
  ].join('\n')
  opts.onStage?.('planning')
  const raw = await withRetry(() => {
    opts.assertActive?.()
    return generateStructured(prompt, schema(candidateCount), resultSchema, {
    system: '한국어 Threads 소재 기획자다. 참고 데이터는 고정 사실과 반복 대조용이며 문장 예시가 아니다. 각기 다른 이야깃거리를 만든다.',
    toolName: 'plan_post_topics', toolDescription: '다양한 소재 후보와 접근법을 반환한다.', maxTokens: 8192, images: opts.images,
    })
  }, 3, { patient: true, check: opts.assertActive })
  const proposed = resultSchema.parse(raw).ideas
  assertPersona()
  opts.assertActive?.()
  opts.onStage?.('editing')
  const edited = await withRetry(() => {
    opts.assertActive?.()
    return generateStructured([
    `아래 후보를 검토해 서로 다른 최종 소재 ${opts.count}개만 반환한다. 후보를 그대로 승인하는 작업이 아니다.`,
    `게시 기준: ${topicCalendar(opts.at ?? new Date())}`,
    '1. recentTopics·discardedTopics와 같은 대상/상황/핵심 논점인지 의미로 비교한다. 같은 이야기를 단어만 바꾼 후보는 버리거나 발상을 바꾼다.',
    '2. 후보끼리 비교한다. 대상은 달라도 같은 행동 분류·성격 추측·흔적에서 의미 찾기 같은 발상만 반복되면 대표 하나만 남긴다. 새 카테고리 목록을 만들지는 않는다.',
    '3. 전체가 관찰·감상에 몰렸는지 확인한다. 감정의 온도·이야기의 출발·길이를 다양하게 하되 기계적인 유형별 할당표로 채우지 않는다.',
    '개인의 살림·직업·수업에만 매달린 목록도 편중이다. 그 사람의 이력을 몰라도 성립하는 의견·호기심·상상으로 범위를 넓힌다.',
    '4. 인물의 과거 직업을 빼도 할 말이 되는지 확인한다. 사용자가 그 경험을 지정한 경우가 아니면 불필요한 직업 연결을 제거한다.',
    '5. 억지 비유·과장된 의미 부여·해보지 않았다는 불필요한 해명은 걷어낸다. 지정된 소재 안의 다른 논점과 자연스러운 상상은 허용한다.',
    '쓸 만한 후보가 부족하면 새 후보로 교체해서 요청한 개수를 채운다. 수정 이유나 자기평가는 반환하지 말고 최종 subject/premise/approach만 반환한다.',
    ...(hasMediaSlots ? ['mediaSlots의 각 slot마다 정확히 하나의 최종 소재를 반환한다. 해당 슬롯에 배정된 사진에서 벗어나거나 다른 슬롯의 사진으로 바꾸지 않는다. slot 번호를 반드시 포함한다.'] : []),
    opts.angle ? `사용자가 정한 글의 결은 유지한다: ${opts.angle}` : '글의 결은 자유다.',
    JSON.stringify({ ...context, candidates: proposed }),
  ].join('\n'), schema(opts.count), resultSchema, {
    system: '한국어 Threads의 소재 편집자다. 최근 글과 의미상 반복되는 기획, 묶음의 편중, 부자연스러운 발상을 교체한다. 문장이 매끈한 것과 소재가 다른 것은 별개다.',
    toolName: 'edit_post_topics', toolDescription: '반복과 편중을 검토한 최종 소재를 반환한다.', maxTokens: 8192, images: opts.images,
    })
  }, 3, { patient: true, check: opts.assertActive })
  const { ideas: candidates } = resultSchema.parse(edited)
  const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')
  // A user-specified subject may recur with genuinely different points of view.
  const seen = new Set<string>()
  const slots = new Set<number>()
  const ideas = candidates.filter(idea => {
    if (hasMediaSlots && (idea.slot === undefined || slots.has(idea.slot))) return false
    const premise = key(idea.premise)
    if (seen.has(premise)) return false
    seen.add(premise)
    if (idea.slot !== undefined) slots.add(idea.slot)
    return true
  }).slice(0, opts.count)
  if (ideas.length < opts.count) {
    throw new Error('주제 기획에 중복 소재가 있어 본문 생성을 시작하지 않았습니다. 기획 내용을 다시 확인해 주세요.')
  }
  if (hasMediaSlots) ideas.sort((a, b) => a.slot! - b.slot!)
  if (candidates.length !== ideas.length) logWarn('generator', '기획 응답의 여분·중복 소재를 제외했습니다.', { received: candidates.length, selected: ideas.length })
  assertPersona()
  return ideas.map(({ subject, premise, approach }) => ({ subject, premise, approach }))
}
