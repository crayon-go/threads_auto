import { z } from 'zod'
import { generateStructured, withRetry } from '@/lib/clients/claude'

/** Route explicit reasoning to a separate reader; do not review every incidental number. */
export function needsCalculationReview(point: string, texts: string[]): boolean {
  return /계산|곱(?:하|해|셈)|나누(?:면|어|기)|더하|빼(?:면|기)|\d[^\n]{0,20}[×÷=]/u.test([point, ...texts].join('\n'))
}

export async function reviewCalculations(input: { point: string; texts: string[] }, assertCurrent = () => {}) {
  const schema = z.object({ point: z.string().trim().min(1).max(500),
    texts: z.array(z.string().trim().min(1)).length(input.texts.length),
    needs_review: z.boolean(), review_reason: z.string().default('') })
  assertCurrent()
  const result = await withRetry(() => {
    assertCurrent()
    return generateStructured([
      '같은 소재의 스타일별 본문이다. 글의 소재·관점·상상·말투는 유지하면서 계산과 시간 관계를 교정한다.',
      '상상이나 비현실적인 전제 자체는 오류가 아니다. 그 전제 안에서 계산의 대상과 근거가 맞는지 본다.',
      '현재 나이·지나간 기간을 곱해서 미래에 남은 횟수를 구할 수는 없다. 남은 기간이라는 가정이 있어야 미래 횟수를 계산할 수 있다.',
      '기준이나 가정을 독자가 알 수 없으면 계산을 삭제하고 원래의 생각을 말로 풀어 쓴다. 틀린 계산 뒤에 그저 정확하지 않다는 변명을 붙이지 않는다.',
      '각 스타일을 독립적으로 읽어도 계산의 기준·가정이 남아 있어야 한다. 같은 사실을 유지하고 새로운 경력 회상이나 사건을 덧붙이지 않는다.',
      '본문 순서와 개수는 반드시 유지한다. 수정할 필요가 없는 글은 그대로 둔다. 판단하기 어려운 문제가 남으면 needs_review=true와 사유를 남긴다.',
      JSON.stringify(input),
    ].join('\n'), { type: 'object', properties: {
      point: { type: 'string' }, texts: { type: 'array', minItems: input.texts.length, maxItems: input.texts.length, items: { type: 'string' } },
      needs_review: { type: 'boolean' }, review_reason: { type: 'string' },
    }, required: ['point','texts','needs_review','review_reason'] }, schema, {
      system: '한국어 글의 계산·인과 관계를 검토하는 편집자다. 숫자를 그럴듯하게 바꾸지 않고 기준이 맞는지 따진다. 원래 소재와 각 글의 말투는 보존한다.',
      toolName: 'review_post_calculations', toolDescription: '논리 검토를 반영한 같은 순서의 본문을 반환한다.', maxTokens: 8192,
    })
  })
  assertCurrent()
  return schema.parse(result)
}
