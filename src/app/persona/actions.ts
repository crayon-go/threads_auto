'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getPersona, updatePersona } from '@/lib/services/persona'
import { getDb } from '@/lib/db'
import { hasCompleteEditForm, PERSONA_EDIT_FIELDS, personaEditVersion } from '@/lib/services/edit-versions'
import { logInfo } from '@/lib/activity-log'

export type ActionResult = { ok: boolean; message: string; version?: string }

const personaSchema = z.object({
  name: z.string().trim().min(1, '이름을 입력하세요.').max(40),
  age: z.coerce.number().int().min(1).max(120).nullable(),
  job: z.string().trim().max(80).nullable(),
  tone: z.string().trim().max(1000).nullable(),
  // 여러 줄로 적을 수 있게 열어 뒀으므로 한 줄이던 때보다 한도를 넉넉히 둔다
  interests: z.string().trim().max(1200).nullable(),
  bio: z.string().trim().max(2000).nullable(),
  system_prompt_extra: z.string().trim().max(2000).nullable(),
})

function emptyToNull(v: FormDataEntryValue | null): string | null {
  // 브라우저는 textarea 줄바꿈을 CRLF 로 보낸다(HTML 규격). 그대로 저장하면 프롬프트에
  // \r 이 섞여 들어가고 DB 값도 눈에 안 보이게 지저분해지므로 LF 로 통일한다.
  const s = typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : ''
  return s === '' ? null : s
}

export async function savePersona(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  if (!hasCompleteEditForm(formData, ['persona_id', ...PERSONA_EDIT_FIELDS]) ||
      !/^[1-9]\d*$/.test(formData.get('persona_id') as string)) {
    return { ok: false, message: '페르소나 입력 또는 편집 버전이 누락되었거나 잘못되었습니다. 입력을 보관한 뒤 페이지를 다시 여세요.' }
  }
  const parsed = personaSchema.safeParse({
    name: formData.get('name'),
    age: emptyToNull(formData.get('age')),
    job: emptyToNull(formData.get('job')),
    tone: emptyToNull(formData.get('tone')),
    interests: emptyToNull(formData.get('interests')),
    bio: emptyToNull(formData.get('bio')),
    system_prompt_extra: emptyToNull(formData.get('system_prompt_extra')),
  })

  if (!parsed.success) {
    const first = parsed.error.issues[0]
    return { ok: false, message: first?.message ?? '입력값을 확인하세요.' }
  }

  const version = getDb().transaction(() => {
    const persona = getPersona()
    if (String(persona.id) !== formData.get('persona_id') ||
        personaEditVersion(persona) !== formData.get('version')) return null
    updatePersona(persona.id, parsed.data)
    return personaEditVersion(getPersona())
  }).immediate()
  if (!version) {
    return { ok: false, message: '다른 곳에서 페르소나를 변경했거나 삭제했습니다. 입력은 유지했습니다. 입력을 보관한 뒤 페이지를 다시 열어 최신 페르소나와 비교하세요.' }
  }

  logInfo('persona', `페르소나 수정: ${parsed.data.name}`)
  revalidatePath('/persona')
  // 홈 헤더가 페르소나 이름을 보여 주므로 같이 갱신한다
  revalidatePath('/')
  return { ok: true, version, message: '페르소나를 저장했습니다.' }
}

/* ── '쓰지 말 것' 목록 ─────────────────────────────────── */

const ruleId = z.number().int().positive()

export async function updateRuleAction(id: number, rule: string): Promise<ActionResult> {
  if (!ruleId.safeParse(id).success || typeof rule !== 'string') return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { updateDeletionRule } = await import('@/lib/services/deletion-rules')
  const r = updateDeletionRule(id, rule.replace(/\r\n?/g, '\n'))
  revalidatePath('/persona')
  return r
}

export async function deleteRuleAction(id: number): Promise<ActionResult> {
  if (!ruleId.safeParse(id).success) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { deleteDeletionRule } = await import('@/lib/services/deletion-rules')
  const r = deleteDeletionRule(id)
  revalidatePath('/persona')
  return r
}

/** 글을 지우지 않고 직접 더한다. 같은 내용이 있으면 합친다. */
export async function addRuleAction(rule: string): Promise<ActionResult> {
  const text = typeof rule === 'string' ? rule.replace(/\r\n?/g, '\n').trim() : ''
  if (!text) return { ok: false, message: '내용을 입력하세요.' }
  const { addDeletionReason } = await import('@/lib/services/deletion-rules')
  const r = addDeletionReason(text)
  revalidatePath('/persona')
  return { ok: true, message: r.merged ? '같은 내용이 이미 있어 합쳤습니다.' : '더했습니다. 다음 글부터 반영됩니다.' }
}
