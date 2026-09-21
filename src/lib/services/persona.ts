import { getDb } from '@/lib/db'
import { SQL_NOW } from '@/lib/time'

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

/** Claude 프롬프트에 넣을 페르소나 서술 */
export function personaPrompt(p: Persona): string {
  const lines = [
    `이름: ${p.name}`,
    p.age ? `나이: ${p.age}세` : null,
    p.job ? `직업: ${p.job}` : null,
    entry('관심사 (소재 후보이며 실제 사건 기록은 아님)', p.interests),
    entry('배경', p.bio),
    entry('말투 (예시 문장은 실제 경험으로 간주하지 않음)', p.tone),
  ].filter(Boolean)
  let out = lines.join('\n')
  if (p.system_prompt_extra) out += `\n\n추가 지침:\n${p.system_prompt_extra}`
  return out
}
