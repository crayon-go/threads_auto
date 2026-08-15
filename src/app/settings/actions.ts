'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { setSettings } from '@/lib/settings'
import { getPersona, updatePersona } from '@/lib/services/persona'
import { logInfo, logWarn } from '@/lib/activity-log'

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
  logInfo('settings', `페르소나 수정: ${parsed.data.name}`)
  revalidatePath('/settings')
  revalidatePath('/')
  return { ok: true, message: '페르소나를 저장했습니다.' }
}

const scheduleSchema = z
  .object({
    posts_per_day_min: z.coerce.number().int().min(0).max(10),
    posts_per_day_max: z.coerce.number().int().min(0).max(10),
    active_hours_start: z.coerce.number().int().min(0).max(23),
    active_hours_end: z.coerce.number().int().min(1).max(24),
    min_gap_minutes: z.coerce.number().int().min(0).max(720),
    reply_check_interval_min: z.coerce.number().int().min(10).max(1440),
    // 화면에서는 퍼센트(0~100)로 받고 저장은 0~1 비율로 한다
    question_post_ratio: z.coerce.number().int().min(0).max(100),
    media_post_ratio: z.coerce.number().int().min(0).max(100),
    auto_publish: z.boolean(),
    image_variation_enabled: z.boolean(),
    image_variation_prompt: z.string().trim().max(4000),
    keywords: z.array(z.string().trim().min(1).max(50)).max(20),
  })
  .refine((v) => v.posts_per_day_min <= v.posts_per_day_max, {
    message: '하루 게시 개수의 최소값이 최대값보다 큽니다.',
  })
  .refine((v) => v.active_hours_start < v.active_hours_end, {
    message: '게시 허용 시간대의 시작이 종료보다 늦습니다.',
  })

export async function saveSchedule(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const keywords = String(formData.get('keywords') ?? '')
    .split(/[\n,]/)
    .map((k) => k.trim())
    .filter(Boolean)

  const parsed = scheduleSchema.safeParse({
    posts_per_day_min: formData.get('posts_per_day_min'),
    posts_per_day_max: formData.get('posts_per_day_max'),
    active_hours_start: formData.get('active_hours_start'),
    active_hours_end: formData.get('active_hours_end'),
    min_gap_minutes: formData.get('min_gap_minutes'),
    reply_check_interval_min: formData.get('reply_check_interval_min'),
    question_post_ratio: formData.get('question_post_ratio'),
    media_post_ratio: formData.get('media_post_ratio'),
    auto_publish: formData.get('auto_publish') === 'on',
    image_variation_enabled: formData.get('image_variation_enabled') === 'on',
    image_variation_prompt: formData.get('image_variation_prompt') ?? '',
    keywords,
  })

  if (!parsed.success) {
    const first = parsed.error.issues[0]
    return { ok: false, message: first?.message ?? '입력값을 확인하세요.' }
  }

  const data = parsed.data

  // 허용 시간대 폭에 최소 간격이 물리적으로 안 들어가는 조합을 막는다.
  // 슬롯 N개를 gap 간격으로 놓으려면 (N-1) * gap 이 시간대 안에 들어가야 한다.
  const windowMinutes = (data.active_hours_end - data.active_hours_start) * 60
  const needed = Math.max(0, data.posts_per_day_max - 1) * data.min_gap_minutes
  if (needed > windowMinutes) {
    const feasible = Math.floor(windowMinutes / Math.max(1, data.min_gap_minutes)) + 1
    return {
      ok: false,
      message:
        `허용 시간대(${data.active_hours_end - data.active_hours_start}시간)에 ` +
        `${data.min_gap_minutes}분 간격으로는 최대 ${feasible}개까지만 배치할 수 있습니다. ` +
        '개수를 줄이거나 간격·시간대를 조정하세요.',
    }
  }

  // 퍼센트로 받은 두 값만 0~1 비율로 바꿔 저장한다
  setSettings({
    ...data,
    question_post_ratio: data.question_post_ratio / 100,
    media_post_ratio: data.media_post_ratio / 100,
  })
  if (data.auto_publish) {
    logWarn('settings', '자동 게시 모드가 켜졌습니다. 이후 생성된 글은 승인 없이 게시됩니다.')
  }
  logInfo('settings', '게시 설정 저장', {
    perDay: `${data.posts_per_day_min}~${data.posts_per_day_max}`,
    hours: `${data.active_hours_start}-${data.active_hours_end}`,
    gap: data.min_gap_minutes,
  })
  revalidatePath('/settings')
  revalidatePath('/')
  return { ok: true, message: '게시 설정을 저장했습니다.' }
}
