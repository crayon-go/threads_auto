'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getPersona, updatePersona } from '@/lib/services/persona'
import { logInfo } from '@/lib/activity-log'

export type ActionResult = { ok: boolean; message: string }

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
  const parsed = personaSchema.safeParse({
    name: formData.get('name') ?? '',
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

  const persona = getPersona()
  if (persona.id === 0) {
    return { ok: false, message: '페르소나 레코드가 없습니다. 앱을 재시작해 주세요.' }
  }

  updatePersona(persona.id, parsed.data)
  logInfo('persona', `페르소나 수정: ${parsed.data.name}`)
  revalidatePath('/persona')
  // 홈 헤더가 페르소나 이름을 보여 주므로 같이 갱신한다
  revalidatePath('/')
  return { ok: true, message: '페르소나를 저장했습니다.' }
}
