import { isUploadKey } from '../../lib/media/upload-rules'

export const GENERATE_STORAGE_KEY = 'threads-auto:generation-draft:v1'
export type GenerationDraft = { choice: { angle: string; voice: string; media: string }; topics: number; extra: string; pending: Record<string, string> | null }
const media = ['none', 'auto', 'video', 'person', 'scene']
const angles = ['', 'free', 'question', 'daily', 'struggle', 'tip', 'progress']

export function loadGenerationDraft(): GenerationDraft | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(GENERATE_STORAGE_KEY) ?? 'null')
    if (!value || !angles.includes(value.choice?.angle) || !media.includes(value.choice?.media) ||
        typeof value.extra !== 'string' || value.extra.length > 500 || !Number.isInteger(value.topics) || value.topics < 1 || value.topics > 10) return null
    if (value.pending !== null && value.pending !== undefined &&
        (typeof value.pending !== 'object' || Array.isArray(value.pending) || !isUploadKey(value.pending.request_id) || !Object.values(value.pending).every(item => typeof item === 'string'))) return null
    return { choice: { angle: value.choice.angle, media: value.choice.media, voice: typeof value.choice.voice === 'string' ? value.choice.voice : '' },
      topics: value.topics, extra: value.extra, pending: value.pending ?? null }
  } catch { return null }
}

export function saveGenerationDraft(value: GenerationDraft): boolean {
  try { sessionStorage.setItem(GENERATE_STORAGE_KEY, JSON.stringify(value)); return true } catch { return false }
}

export function generationFormSnapshot(data: FormData): Record<string,string> {
  // Keep the form's own field order so a restored request is the identical payload.
  const out: Record<string,string> = {}
  for (const [key, value] of data.entries()) {
    if (['request_id','angle','voice','media','topics','extra'].includes(key) && typeof value === 'string' && !(key in out)) out[key] = value
  }
  return out
}

export function restoreGenerationForm(snapshot: Record<string,string>): FormData {
  const data = new FormData()
  for (const [key,value] of Object.entries(snapshot)) data.set(key,value)
  return data
}
