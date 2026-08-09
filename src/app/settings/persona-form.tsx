'use client'

import { useActionState } from 'react'
import { Save, UserRound } from 'lucide-react'
import { Card, CardTitle, Alert } from '@/components/ui'
import { Field, Input, Textarea } from '@/components/form'
import { SubmitButton } from '@/components/button'
import { savePersona, type ActionResult } from './actions'
import type { Persona } from '@/lib/services/persona'

export function PersonaForm({ persona }: { persona: Persona }) {
  const [state, action] = useActionState<ActionResult | null, FormData>(savePersona, null)

  return (
    <Card as="section">
      <CardTitle icon={UserRound}>작성자 페르소나</CardTitle>
      <p className="mb-3 text-xs text-muted-foreground">
        여기 적은 내용이 글과 답글 생성 프롬프트에 그대로 들어갑니다. 구체적인 경험과 말투를 적을수록
        일관된 글이 나옵니다.
      </p>

      <form action={action} className="flex flex-col gap-3">
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="이름" htmlFor="name">
            <Input id="name" name="name" defaultValue={persona.name} required maxLength={40} />
          </Field>
          <Field label="나이" htmlFor="age" hint="비워둘 수 있습니다">
            <Input
              id="age"
              name="age"
              type="number"
              min={1}
              max={120}
              defaultValue={persona.age ?? ''}
            />
          </Field>
          <Field label="직업" htmlFor="job">
            <Input id="job" name="job" defaultValue={persona.job ?? ''} maxLength={80} />
          </Field>
        </div>

        <Field
          label="관심사"
          htmlFor="interests"
          hint="콤마로 구분. 글 주제를 뽑는 재료가 됩니다."
        >
          <Input
            id="interests"
            name="interests"
            defaultValue={persona.interests ?? ''}
            maxLength={600}
          />
        </Field>

        <Field label="말투" htmlFor="tone" hint="예: 담백한 반말체, 이모지 최소, 과장 금지">
          <Textarea id="tone" name="tone" rows={2} defaultValue={persona.tone ?? ''} maxLength={600} />
        </Field>

        <Field
          label="배경 서사"
          htmlFor="bio"
          hint="어떤 사람인지. 경험이 구체적이면 글이 덜 뻔해집니다."
        >
          <Textarea id="bio" name="bio" rows={4} defaultValue={persona.bio ?? ''} maxLength={2000} />
        </Field>

        <Field
          label="추가 지침"
          htmlFor="system_prompt_extra"
          hint="프롬프트 끝에 그대로 덧붙습니다. 금지 표현이나 지켜야 할 규칙을 적으세요."
        >
          <Textarea
            id="system_prompt_extra"
            name="system_prompt_extra"
            rows={4}
            defaultValue={persona.system_prompt_extra ?? ''}
            maxLength={2000}
            className="font-mono text-xs"
          />
        </Field>

        {state ? (
          <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert>
        ) : null}

        <div>
          <SubmitButton icon={Save}>페르소나 저장</SubmitButton>
        </div>
      </form>
    </Card>
  )
}
