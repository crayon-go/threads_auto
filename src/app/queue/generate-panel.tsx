'use client'

/**
 * 승인 큐 상단의 "AI 생성" 패널.
 *
 * 주제 수(1~10)를 고르면 주제마다 스타일이 다른 글 5개를 서버가 뒤에서 만든다. 버튼은 요청만 하고 바로 끝나고,
 * 진행은 아래 주제 묶음에 보인다. 말투는 고르지 않는다 — 스타일 5개가 말투·이모지·길이를 서로 다르게 쓴다.
 * 첨부는 셀렉트 대신 펼친 버튼으로 둔다. 사진은 항상 1장이고, 인물 있는/없는 사진을 고른다.
 *
 * pending 은 `useActionState` 가 직접 주는 값을 쓴다. `useFormStatus` 는 form 컨텍스트를
 * 타고 오는 값이라 버튼을 감싸는 구조가 조금 바뀌어도 조용히 false 로 남는다 — 실제로
 * "생성 중 표시가 안 보인다" 는 제보가 있었고, 컨텍스트 의존을 없애는 쪽이 확실하다.
 */
import { useActionState, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Sparkles, Wand2 } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { ChoiceGroup, Field, Input, Select } from '@/components/form'
import { generationFormSnapshot, loadGenerationDraft, restoreGenerationForm, saveGenerationDraft } from './generate-storage'
import {
  generatePostAction,
  rememberGenerateOptions,
  type ActionResult,
  type GenerateDefaults,
} from './actions'

/** 서버의 ANGLES 와 같은 순서 — 라벨만 화면용으로 들고 온다. */
const ANGLE_OPTIONS = [
  { value: '', label: '자유롭게 (추천)' },
  { value: 'question', label: '질문 — 답글을 부른다' },
  { value: 'daily', label: '일상 기록' },
  { value: 'struggle', label: '솔직한 어려움' },
  { value: 'tip', label: '내가 써 본 방법' },
  { value: 'progress', label: '변화 기록' },
] as const

/** 사진은 항상 1장이다. 인물 있는 사진·없는 사진을 고를 수 있다. */
type MediaChoice = 'none' | 'auto' | 'person' | 'scene' | 'video'

export function GeneratePanel({
  claudeReady,
  personImages,
  sceneImages,
  inboxVideos,
  defaults,
}: {
  claudeReady: boolean
  /** 게시에 쓸 수 있는 인물 있는 사진 수 */
  personImages: number
  /** 게시에 쓸 수 있는 인물 없는 사진 수 */
  sceneImages: number
  inboxVideos: number
  /** 마지막으로 고른 값 (설정에 저장돼 있다). 고르는 즉시 다시 저장한다 */
  defaults: GenerateDefaults
}) {
  const [requestKey, setRequestKey] = useState('')
  const [unknown, setUnknown] = useState(false)
  const [extra, setExtra] = useState('')
  const [choice, setChoice] = useState(defaults)
  const [topics, setTopics] = useState(3)
  const [hydrated, setHydrated] = useState(false)
  const pendingSnapshot = useRef<Record<string,string> | null>(null)
  const submitted = useRef<FormData | null>(null)
  useEffect(() => {
    const saved = loadGenerationDraft()
    if (saved) {
      setChoice(saved.choice); setTopics(saved.topics); setExtra(saved.extra)
      pendingSnapshot.current = saved.pending
      if (saved.pending) { submitted.current = restoreGenerationForm(saved.pending); setUnknown(true) }
    }
    setRequestKey(saved?.pending?.request_id ?? crypto.randomUUID())
    setHydrated(true)
  }, [])
  useEffect(() => {
    if (hydrated) saveGenerationDraft({ choice, topics, extra, pending: pendingSnapshot.current })
  }, [hydrated, choice, topics, extra, requestKey])
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(
    async (previous, data) => {
      submitted.current ??= data
      pendingSnapshot.current ??= generationFormSnapshot(submitted.current)
      if (!saveGenerationDraft({ choice, topics, extra, pending: pendingSnapshot.current })) {
        if (!unknown) { submitted.current = null; pendingSnapshot.current = null }
        return { ok: false, message: '브라우저에 요청 번호를 보관하지 못해 생성을 시작하지 않았습니다. 저장 공간 설정을 확인한 뒤 다시 시도하세요.' }
      }
      try {
        const result = await generatePostAction(previous, submitted.current)
        submitted.current = null
        pendingSnapshot.current = null
        setUnknown(false)
        setRequestKey(crypto.randomUUID())
        if (result.ok) setExtra('')
        saveGenerationDraft({ choice, topics, extra: result.ok ? '' : extra, pending: null })
        return result
      } catch {
        setUnknown(true)
        return { ok: false, message: '접수 응답을 확인하지 못했습니다. 입력을 유지했습니다. 같은 요청 확인을 누르면 중복 생성 없이 접수 여부를 다시 확인합니다.' }
      }
    },
    null,
  )
  // 제어 컴포넌트로 둔다 — defaultValue 만 쓰면 새로고침마다 서버 기본값으로 돌아간다
  // 한 번에 만들 주제 수. 주제마다 스타일이 다른 글 5개가 나온다

  function pick(field: keyof GenerateDefaults, value: string) {
    setChoice((c) => ({ ...c, [field]: value }))
    // 실패해도 화면 값은 이미 바뀌었고 다음 선택에서 다시 저장되니 조용히 넘어간다
    void rememberGenerateOptions({ [field]: value }).catch(() => {})
  }

  return (
    <Card as="section">
      <CardTitle icon={Sparkles}>AI로 글 생성</CardTitle>

      {!claudeReady ? (
        <Alert tone="warn" title="Claude 키가 없어 목업 문장이 생성됩니다">
          <code className="font-mono">.env.local</code> 에{' '}
          <code className="font-mono">AWS_BEARER_TOKEN_BEDROCK</code> 을 넣고 서버를 재시작하세요.
        </Alert>
      ) : null}

      <form action={action} aria-busy={pending} className="mt-1 flex flex-col gap-2.5">
        <input type="hidden" name="request_id" value={requestKey} />
        <ChoiceGroup<MediaChoice>
          name="media"
          label="첨부"
          value={choice.media as MediaChoice}
          disabled={pending || unknown}
          onChange={(value) => pick('media', value)}
          options={[
            { value: 'none', label: '텍스트만' },
            { value: 'auto', label: '자동' },
            { value: 'person', label: '인물 사진', count: personImages, disabled: personImages === 0 },
            { value: 'scene', label: '인물 없는 사진', count: sceneImages, disabled: sceneImages === 0 },
            { value: 'video', label: '영상', count: inboxVideos, disabled: inboxVideos === 0 },
          ]}
        />

        <div className="grid gap-2.5 md:grid-cols-[1fr_1fr_2fr]">
          <Field label="글의 결" htmlFor="angle">
            <Select
              id="angle"
              name="angle"
              value={choice.angle}
              disabled={pending || unknown}
              onChange={(e) => pick('angle', e.target.value)}
            >
              {ANGLE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="주제 개수" htmlFor="topics" hint={`주제마다 스타일 5개 · 모두 ${topics * 5}개`}>
            <Select id="topics" name="topics" value={topics} disabled={pending || unknown} onChange={(e) => setTopics(Number(e.target.value))}>
              {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>{`${n}개`}</option>
              ))}
            </Select>
          </Field>

          <Field label="소재·요청 (선택)" htmlFor="extra">
            <Input
              id="extra"
              name="extra"
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
              disabled={pending || unknown}
              maxLength={500}
              placeholder="비워 두면 알아서 고릅니다"
            />
          </Field>
        </div>

        <div>
          {/* 라벨이 초마다 바뀌므로 tnum 으로 폭을 고정한다 (버튼이 들썩이지 않게) */}
          <Button type="submit" variant="primary" icon={Wand2} loading={pending} disabled={!requestKey} className="tnum">
            {pending ? '요청 중…' : unknown ? '같은 요청 확인' : `주제 ${topics}개 생성`}
          </Button>
        </div>


        {unknown && !state ? <Alert tone="warn">응답이 확인되지 않은 이전 요청을 복원했습니다. 같은 요청 확인을 누르면 추가 생성 없이 접수 여부를 확인합니다.</Alert> : null}
        {state && !pending ? (
          <Alert tone={state.ok ? 'success' : 'danger'}>
            {state.message}
            {state.postId ? <Link className="ml-2 underline" href={`/queue?post=${state.postId}#post-${state.postId}`}>초안 #{state.postId} 확인</Link> : null}
          </Alert>
        ) : null}
      </form>
    </Card>
  )
}
