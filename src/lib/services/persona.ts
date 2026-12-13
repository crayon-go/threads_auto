import { getDb } from '@/lib/db'
import { getSettings } from '@/lib/settings'
import { SQL_NOW, seoulDateKey } from '@/lib/time'

export type Persona = {
  id: number
  name: string
  age: number | null
  job: string | null
  tone: string | null
  interests: string | null
  bio: string | null
  system_prompt_extra: string | null
  updated_at: string
}

export type PersonaInput = Omit<Persona, 'id' | 'updated_at'>

/** 페르소나를 바꾼 시각 — 이보다 앞의 글은 본보기로 쓰지 않는다 (SQL julianday 비교용, 없으면 아주 옛날) */
export function personaSince(): string {
  return getSettings().persona_since || '1970-01-01T00:00:00Z'
}

/** 현재는 페르소나 1개 운영. 항상 가장 낮은 id 를 쓴다. */
export function getPersona(): Persona {
  const row = getDb().prepare('SELECT * FROM personas ORDER BY id LIMIT 1').get() as
    | Persona
    | undefined
  if (row) return row
  // DB 시딩이 어떤 이유로 실패한 경우의 안전망
  return {
    id: 0,
    name: '페르소나 미설정',
    age: null,
    job: null,
    tone: null,
    interests: null,
    bio: null,
    system_prompt_extra: null,
    updated_at: '',
  }
}

export function updatePersona(id: number, input: PersonaInput): void {
  getDb()
    .prepare(
      `UPDATE personas SET
         name = @name, age = @age, job = @job, tone = @tone,
         interests = @interests, bio = @bio, system_prompt_extra = @system_prompt_extra,
         updated_at = ${SQL_NOW}
       WHERE id = @id`,
    )
    .run({ ...input, id })
}

/**
 * 여러 줄로 입력된 값을 `라벨: 값` 한 항목으로 만든다.
 *
 * 관심사·배경·말투는 설정 화면에서 여러 줄로 적을 수 있다. 그 줄바꿈을 그대로 두면
 * 둘째 줄부터 라벨 없이 떠 있어 프롬프트에서 어느 항목인지 알 수 없다.
 * 그래서 여러 줄이면 `-` 목록으로 들여쓴다.
 */
function entry(label: string, value: string | null): string | null {
  const text = value?.trim()
  if (!text) return null
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length <= 1) return `${label}: ${lines[0] ?? text}`
  return `${label}:\n${lines.map((l) => (l.startsWith('-') ? l : `- ${l}`)).join('\n')}`
}

/**
 * 배경에 '딸 생일: YYYY-MM-DD' 가 있으면 오늘 기준 생후 일수를 한 줄 더한다 (2026-12-13 대개편 — 생후 50일 아빠).
 * 배경에 '50일' 로 박아 두면 한 달 뒤에도 50일이라고 쓴다.
 */
export function babyAgeLine(bio: string | null, now = new Date()): string | null {
  const m = bio?.match(/딸\s*생일\s*[:：]\s*(\d{4}-\d{2}-\d{2})/)
  if (!m) return null
  const born = Date.parse(`${m[1]}T00:00:00+09:00`)
  if (Number.isNaN(born)) return null
  const today = Date.parse(`${seoulDateKey(now)}T00:00:00+09:00`)
  const days = Math.floor((today - born) / 86_400_000)
  if (days < 0) return null
  // 생후 일수는 태어난 날을 1일로 센다 (한국에서 50일·100일 잔치를 셀 때와 같이)
  return `딸 나이: 오늘 기준 생후 ${days + 1}일`
}

/** Claude 프롬프트에 넣을 페르소나 서술 */
export function personaPrompt(p: Persona): string {
  const lines = [
    `이름: ${p.name}`,
    p.age ? `나이: ${p.age}세` : null,
    p.job ? `직업: ${p.job}` : null,
    entry('관심사 (소재 후보이며 실제 사건 기록은 아님)', p.interests),
    entry('배경', p.bio),
    babyAgeLine(p.bio),
    entry('말투 (예시 문장은 실제 경험으로 간주하지 않음)', p.tone),
  ].filter(Boolean)
  let out = lines.join('\n')
  if (p.system_prompt_extra) out += `\n\n추가 지침:\n${p.system_prompt_extra}`
  return out
}
