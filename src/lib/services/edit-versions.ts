import { createHash } from 'node:crypto'
import type { PublicSettings } from '@/lib/settings'
import type { Persona } from '@/lib/services/persona'

export const SCHEDULE_EDIT_FIELDS = [
  'posts_per_day_min', 'posts_per_day_max', 'active_hours_start', 'active_hours_end',
  'min_gap_minutes', 'reply_check_interval_min', 'media_every_days', 'media_count', 'question_every_days', 'question_count', 'crew_every_days', 'crew_count', 'coupang_every_days', 'coupang_count', 'shari_every_days', 'shari_count', 'cabin_every_days', 'cabin_count',
  'auto_publish', 'image_variation_enabled', 'image_variation_prompt',
  'media_screen_enabled', 'media_screen_extra_rules',
  'reply_auto_draft', 'reply_auto_publish', 'reply_lookback_days',
  'reply_gap_min_minutes', 'reply_gap_max_minutes',
] as const satisfies readonly (keyof PublicSettings)[]

export const PERSONA_EDIT_FIELDS = [
  'name', 'age', 'job', 'tone', 'interests', 'bio', 'system_prompt_extra',
] as const satisfies readonly (keyof Persona)[]

// Hash exact stored values, not rounded form values or timestamps. Never include tokens.
export function scheduleEditVersion(settings: Pick<PublicSettings, typeof SCHEDULE_EDIT_FIELDS[number]>): string {
  return createHash('sha256').update(JSON.stringify([
    'schedule', SCHEDULE_EDIT_FIELDS.map((key) => [key, settings[key]]),
  ])).digest('hex')
}

export function personaEditVersion(persona: Pick<Persona, 'id' | typeof PERSONA_EDIT_FIELDS[number]>): string {
  return createHash('sha256').update(JSON.stringify([
    'persona', (['id', ...PERSONA_EDIT_FIELDS] as const).map((key) => [key, persona[key]]),
  ])).digest('hex')
}

export function hasCompleteEditForm(form: FormData, fields: readonly string[]): boolean {
  return ['version', ...fields].every((key) => {
    const values = form.getAll(key)
    return values.length === 1 && typeof values[0] === 'string'
  }) && /^[a-f0-9]{64}$/.test(form.get('version') as string)
}
