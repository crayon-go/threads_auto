'use client'

/**
 * 승인 큐 상단의 "AI 생성" 패널.
 *
 * ⚠️ 생성은 **30~60초** 걸린다 (adaptive thinking + 비전). 그래서
 * 1. 제출 중에는 경과 시간을 초 단위로 보여 준다 — 멈춘 게 아니라는 신호가 없으면
 *    사용자가 새로고침하거나 두 번 누른다.
 * 2. 제출 버튼은 `useFormStatus` 로 자동 비활성된다 (SubmitButton).
 */
import { useActionState, useEffect, useRef, useState } from 'react'
import { useFormStatus } from 'react-dom'
import { ChevronDown, Sparkles, Wand2 } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { SubmitButton } from '@/components/button'
import { Field, Input, Select } from '@/components/form'
import {
  generatePostAction,
  rememberGenerateOptions,
  type ActionResult,
  type GenerateDefaults,
} from './actions'

/** 서버의 ANGLES 와 같은 순서 — 라벨만 화면용으로 들고 온다. */
const ANGLE_OPTIONS = [
  { value: '', label: '무작위 (추천)' },
  { value: 'question', label: '질문 — 답글을 부른다' },
  { value: 'daily', label: '일상 기록' },
  { value: 'struggle', label: '솔직한 어려움' },
  { value: 'tip', label: '내가 써 본 방법' },
  { value: 'progress', label: '변화 기록' },
] as const

/** 서버의 VOICES 와 같은 순서. 비워 두면 결·사진 유무를 보고 서버가 고른다. */
const VOICE_OPTIONS = [
  { value: '', label: '결에 맞게 자동 (추천)' },
  { value: 'chat', label: '친구한테 말하듯 — "다들 어떻게 해?"' },
  { value: 'casual', label: '혼잣말·감탄 섞어 — "이거 진짜 편해졌음"' },
  { value: 'scene', label: '장면을 그리듯 — 사진 있는 글에' },
] as const

const MEDIA_OPTIONS = [
  { value: 'none', label: '텍스트만' },
  { value: 'auto', label: '자동 (재고·설정 확률에 맡김)' },
  { value: '1', label: '사진 1장' },
  { value: '2', label: '사진 2장' },
  { value: '3', label: '사진 3장' },
  { value: 'video', label: '영상 1개' },
] as const

export function GeneratePanel({
  claudeReady,
  inboxImages,
  inboxVideos,
  defaults,
}: {
  claudeReady: boolean
  inboxImages: number
  inboxVideos: number
  /** 마지막으로 고른 값 (설정에 저장돼 있다). 고르는 즉시 다시 저장한다 */
  defaults: GenerateDefaults
}) {
  const [state, action] = useActionState<ActionResult | null, FormData>(generatePostAction, null)
  const [open, setOpen] = useState(false)
  // 제어 컴포넌트로 둔다 — defaultValue 만 쓰면 새로고침마다 서버 기본값으로 돌아간다
  const [choice, setChoice] = useState(defaults)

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

      <form action={action} className="mt-1 flex flex-col gap-2.5">
        <div className="grid gap-2.5 md:grid-cols-2">
          <Field
            label="글의 결"
            htmlFor="angle"
            hint="무작위로 두면 질문글이 설정 비율만큼 섞입니다"
          >
            <Select id="angle" name="angle" value={choice.angle} onChange={(e) => pick('angle', e.target.value)}>
              {ANGLE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="첨부"
            htmlFor="media"
            hint={
              inboxImages + inboxVideos === 0
                ? 'media/inbox 가 비어 있어 사진을 고르면 텍스트만 생성됩니다'
                : `사용 가능: 사진 ${inboxImages}장 · 영상 ${inboxVideos}개`
            }
          >
            <Select id="media" name="media" value={choice.media} onChange={(e) => pick('media', e.target.value)}>
              {MEDIA_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="말투"
            htmlFor="voice"
            hint="자동으로 두면 질문글은 대화체, 사진 글은 장면체로 씁니다"
          >
            <Select id="voice" name="voice" value={choice.voice} onChange={(e) => pick('voice', e.target.value)}>
              {VOICE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {/* 추가 지시는 대부분 비워 두므로 접어 둔다 — 기본 화면을 단순하게 유지한다 */}
        <div>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors duration-[180ms] hover:text-foreground md:min-h-0"
          >
            <ChevronDown
              size={14}
              aria-hidden
              className="transition-transform duration-[180ms]"
              style={{ transform: open ? 'rotate(0deg)' : 'rotate(-90deg)' }}
            />
            소재 직접 지정 (선택)
          </button>
          {open ? (
            <div className="mt-1">
              <Field
                label="추가 지시"
                htmlFor="extra"
                hint="예: 오늘 아침 러닝 5km 뛴 이야기로 / 점심 도시락 이야기로"
              >
                <Input
                  id="extra"
                  name="extra"
                  maxLength={500}
                  placeholder="비워 두면 최근 글을 피해 알아서 고릅니다"
                />
              </Field>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SubmitButton icon={Wand2}>글 생성</SubmitButton>
          <Elapsed />
        </div>

        {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}
      </form>
    </Card>
  )
}

/**
 * 생성 중 경과 시간. 30~60초가 정상이라는 것을 숫자로 알려 준다.
 * 이게 없으면 응답 없는 화면처럼 보여 사용자가 중복 제출을 시도한다.
 */
function Elapsed() {
  const { pending } = useFormStatus()
  const [sec, setSec] = useState(0)
  const startedRef = useRef<number | null>(null)

  useEffect(() => {
    if (!pending) {
      startedRef.current = null
      setSec(0)
      return
    }
    startedRef.current = Date.now()
    const id = setInterval(() => {
      if (startedRef.current) setSec(Math.round((Date.now() - startedRef.current) / 1000))
    }, 1000)
    return () => clearInterval(id)
  }, [pending])

  if (!pending) return null
  return (
    <p aria-live="polite" className="text-xs text-muted-foreground">
      <span className="tnum font-mono">{sec}</span>초 경과 — 글을 쓰는 중입니다. 보통 30~60초
      걸립니다.
    </p>
  )
}
