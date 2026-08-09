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

/** Claude 프롬프트에 넣을 페르소나 서술 */
export function personaPrompt(p: Persona): string {
  const lines = [
    `이름: ${p.name}`,
    p.age ? `나이: ${p.age}세` : null,
    p.job ? `직업: ${p.job}` : null,
    p.interests ? `관심사: ${p.interests}` : null,
    p.bio ? `배경: ${p.bio}` : null,
    p.tone ? `말투: ${p.tone}` : null,
  ].filter(Boolean)
  let out = lines.join('\n')
  if (p.system_prompt_extra) out += `\n\n추가 지침:\n${p.system_prompt_extra}`
  return out
}
