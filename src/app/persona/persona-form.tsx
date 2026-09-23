'use client'

import { startTransition, useActionState, useEffect, useRef, useState } from 'react'
import { Save, UserRound } from 'lucide-react'
import { Card, CardTitle, Alert } from '@/components/ui'
import { Field, Input, Textarea } from '@/components/form'
import { SubmitButton } from '@/components/button'
import { savePersona, type ActionResult } from './actions'
import type { Persona } from '@/lib/services/persona'

/**
 * 글자 수 한도에 맞춰 기본 높이를 잡고, 입력이 길어지면 스크롤 대신 세로로 늘어나는 입력칸.
 *
 * `rows` 를 손으로 정하지 않는 이유: 한도가 600자인 칸과 2000자인 칸이 같은 높이면
 * 긴 칸은 계속 스크롤해야 한다. 한도에서 높이를 계산하면 둘이 저절로 비례한다.
 * 150 으로 나누는 건 실측 대신 눈금 맞추기다 — 600/1200/2000자가 각각 4·8·12줄이 되어
 * 차이가 눈에 보이고, 12줄을 넘기면 저장 버튼이 화면 밖으로 밀려난다.
 * 어차피 넘치는 만큼은 아래 `fit()` 이 입력하는 대로 늘려 준다.
 */
function GrowTextarea({
  maxLength,
  defaultValue,
  ...rest
}: {
  id: string
  name: string
  maxLength: number
  defaultValue: string
  className?: string
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [len, setLen] = useState(defaultValue.length)
  const rows = Math.min(12, Math.max(4, Math.round(maxLength / 150)))

  // 내용에 맞춰 높이를 맞춘다. 처음 그릴 때도 한 번 해야 이미 저장된 긴 글이 잘리지 않는다.
  const fit = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto'
    // 기본 높이(rows)보다 작아지지는 않게 둔다 — 빈 칸이 한 줄로 쪼그라들면 눌러쓰기 어렵다
    el.style.height = `${Math.max(el.scrollHeight, el.clientHeight)}px`
  }
  useEffect(() => {
    if (ref.current) fit(ref.current)
  }, [])

  return (
    <>
      <Textarea
        {...rest}
        ref={ref}
        rows={rows}
        maxLength={maxLength}
        defaultValue={defaultValue}
        onInput={(e) => {
          const el = e.currentTarget
          setLen(el.value.length)
          fit(el)
        }}
      />
      <p className="tnum text-right font-mono text-xs text-muted-foreground">
        {len} / {maxLength}
      </p>
    </>
  )
}

export function PersonaForm({ persona: initialPersona, version: initialVersion }: { persona: Persona; version: string }) {
  // The identity, defaults, and version belong to the same captured editor snapshot.
  const [persona] = useState(initialPersona)
  const [version, setVersion] = useState(initialVersion)
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    try {
      const result = await savePersona(prev, data)
      if (result.ok && result.version) setVersion(result.version)
      return result
    }
    catch { return { ok: false, message: '저장 응답을 확인하지 못했습니다. 입력은 유지했습니다. 저장 상태를 확인하세요.' } }
  }, null)

  return (
    <Card as="section">
      <CardTitle icon={UserRound}>작성자 페르소나</CardTitle>
      <p className="mb-3 text-xs text-muted-foreground">
        배경에는 확인된 사실을, 말투에는 표현 방식을 적어 주세요. 말투 예시는 실제 경험으로 취급하지 않습니다. 저장하면 다음 생성부터 반영됩니다.
      </p>

      <form onSubmit={(event) => {
        event.preventDefault()
        // Dispatch manually so React does not reset uncontrolled inputs after a rejected save.
        const data = new FormData(event.currentTarget)
        startTransition(() => action(data))
      }}>
        <input type="hidden" name="version" value={version} />
        <input type="hidden" name="persona_id" value={persona.id} />
        <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3">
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
          hint="줄바꿈 또는 콤마로 여러 개를 적을 수 있습니다. 글 주제를 뽑는 재료가 됩니다."
        >
          <GrowTextarea
            id="interests"
            name="interests"
            maxLength={1200}
            defaultValue={persona.interests ?? ''}
          />
        </Field>

        <Field label="말투" htmlFor="tone" hint="예: 담백한 반말체, 이모지 최소, 과장 금지">
          <GrowTextarea id="tone" name="tone" maxLength={1000} defaultValue={persona.tone ?? ''} />
        </Field>

        <Field
          label="배경 서사"
          htmlFor="bio"
          hint="어떤 사람인지. 경험이 구체적이면 글이 덜 뻔해집니다."
        >
          <GrowTextarea id="bio" name="bio" maxLength={2000} defaultValue={persona.bio ?? ''} />
        </Field>

        <Field
          label="추가 지침"
          htmlFor="system_prompt_extra"
          hint="프롬프트 끝에 그대로 덧붙습니다. 금지 표현이나 지켜야 할 규칙을 적으세요."
        >
          <GrowTextarea
            id="system_prompt_extra"
            name="system_prompt_extra"
            maxLength={2000}
            defaultValue={persona.system_prompt_extra ?? ''}
            className="font-mono text-xs"
          />
        </Field>

        {state ? (
          <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert>
        ) : null}

        <div>
          <SubmitButton icon={Save} disabled={saving}>{saving ? '저장 중...' : '페르소나 저장'}</SubmitButton>
        </div>
        </fieldset>
      </form>
    </Card>
  )
}
