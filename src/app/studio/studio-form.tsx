'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Dices, Wand2 } from 'lucide-react'
import { Alert, Badge } from '@/components/ui'
import { Button } from '@/components/button'
import { Field, Input, Select, Textarea } from '@/components/form'
import { AXIS_LABELS, randomVariationPrompt } from '@/lib/services/studio-prompt'
import { BROWSER_UPLOAD_MAX_FILE_BYTES, BROWSER_UPLOAD_MAX_TOTAL_BYTES, validateBrowserUploads } from '@/lib/media/upload-rules'
import { FilePreview } from './source-preview'
import { formatDuration } from './job-panel'
import { startGeneration, type StartResult } from './actions'

/** Configured deployments, not a live Azure model lookup. */
export type ModelOption = { deployment: string; model: string }

const QUALITY = [
  { value: 'low', label: '저품질 · 빠름', perImageUsd: 0.006, secPerBatch: 45 },
  { value: 'medium', label: '중간', perImageUsd: 0.06, secPerBatch: 80 },
  { value: 'high', label: '고품질 · 얼굴 보존', perImageUsd: 0.211, secPerBatch: 65 },
] as const
const COUNTS = [1, 2, 3, 4, 5, 6, 7, 8]

export function StudioForm({ models, disabled, onCreated }: {
  models: ModelOption[]
  disabled: boolean
  onCreated: (jobId: number) => void
}) {
  const [state, setState] = useState<StartResult | null>(null)
  const [pending, setPending] = useState(false)
  const [unknownResponse, setUnknownResponse] = useState(false)
  const [quality, setQuality] = useState('high')
  const [count, setCount] = useState(4)
  const [file, setFile] = useState<File | null>(null)
  const [prompt, setPrompt] = useState('')
  const [folder, setFolder] = useState('')
  const [model, setModel] = useState(() => models.find((item) => item.deployment === 'gpt-image-2')?.deployment ?? models[0]?.deployment ?? '')
  const [concept, setConcept] = useState<string | null>(null)
  const requestId = useRef<string | null>(null)
  const busy = useRef(false)
  const alive = useRef(false)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  function inputChanged() {
    requestId.current = null
    setState(null)
    setUnknownResponse(false)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy.current || disabled) return
    const error = validateBrowserUploads(file ? [file] : [], { imagesOnly: true })
    if (error) { setState({ ok: false, message: error }); return }
    // No form action: React must not reset the native file control on a failed request.
    const data = new FormData(event.currentTarget)
    if (file) data.set('image', file)
    requestId.current ??= crypto.randomUUID()
    data.set('request_id', requestId.current)
    busy.current = true
    setPending(true)
    setState(null)
    try {
      const result = await startGeneration(null, data)
      if (!alive.current) return
      setState(result)
      if (result.ok && result.jobId) {
        requestId.current = null
        setUnknownResponse(false)
        onCreated(result.jobId)
      } else if (result.ok) {
        setUnknownResponse(true)
        setState({ ok: false, message: '작업 번호를 확인하지 못했습니다. 입력을 바꾸지 않고 다시 누르면 같은 요청을 확인합니다.' })
      } else {
        // StartResult has no separate "definitely not accepted" flag; reuse the ID on every failure.
        setUnknownResponse(true)
      }
    } catch {
      if (alive.current) {
        setUnknownResponse(true)
        setState({ ok: false, message: '요청 응답을 확인하지 못했습니다. 생성이 시작되었을 수 있습니다. 입력을 바꾸지 않고 다시 누르면 같은 요청을 확인합니다.' })
      }
    } finally {
      busy.current = false
      if (alive.current) setPending(false)
    }
  }

  const q = QUALITY.find((item) => item.value === quality) ?? QUALITY[2]
  const estSec = Math.round(q.secPerBatch * (1 + (count - 1) * 0.55))
  const estUsd = q.perImageUsd * count

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={submit} aria-busy={pending}>
        <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3">
          <Field label="원본 이미지" htmlFor="studio-image" hint={`JPG 또는 PNG. 파일당 ${BROWSER_UPLOAD_MAX_FILE_BYTES / 1024 / 1024}MB, 총 ${BROWSER_UPLOAD_MAX_TOTAL_BYTES / 1024 / 1024}MB 이하. 원본 한 장을 바탕으로 편집합니다.`}>
            <input
              id="studio-image" name="image" type="file" accept=".jpg,.jpeg,.png" required
              onChange={(event) => {
                const next = event.target.files?.[0] ?? null
                inputChanged()
                setFile(next)
                const error = validateBrowserUploads(next ? [next] : [], { imagesOnly: true })
                if (error) setState({ ok: false, message: error })
              }}
              className="w-full cursor-pointer rounded-[var(--radius-md)] border border-border bg-card px-2.5 py-2 text-[15px] file:mr-2 file:cursor-pointer file:rounded-[var(--radius-sm)] file:border-0 file:bg-muted file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-foreground"
            />
          </Field>
          {file && !validateBrowserUploads([file], { imagesOnly: true }) ? <FilePreview key={`${file.name}:${file.size}:${file.lastModified}`} file={file} /> : null}
          <Field label="프롬프트" htmlFor="studio-prompt" hint={`랜덤 생성은 ${AXIS_LABELS.join(' · ')} 중 하나를 주인공으로 잡고 다른 축을 곁들입니다. 같은 물건·같은 장소라는 조건은 항상 붙습니다.`}>
            <Textarea id="studio-prompt" name="prompt" rows={5} required maxLength={32000} value={prompt} onChange={(event) => {
              inputChanged(); setPrompt(event.target.value); setConcept(null)
            }} placeholder="아래 '랜덤 프롬프트'를 누르거나 직접 적으세요." className="!transition-none" />
          </Field>
          <div className="-mt-1 flex flex-wrap items-center gap-2">
            <Button type="button" icon={Dices} size="sm" className="!transition-none" onClick={() => {
              inputChanged()
              const result = randomVariationPrompt()
              setPrompt(result.prompt)
              setConcept(result.concept)
            }}>랜덤 프롬프트</Button>
            {concept ? <Badge tone="info">컨셉 · {concept}</Badge> : <span className="text-xs text-muted-foreground">누를 때마다 다른 컨셉이 나옵니다. 마음에 안 들면 다시 누르세요.</span>}
          </div>
          <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-4">
            <Field label="모델" htmlFor="studio-model" hint="설정된 배포 목록입니다. 실시간 조회하지 않습니다.">
              <Select id="studio-model" name="model" required value={model} onChange={(event) => { inputChanged(); setModel(event.target.value) }} className="!transition-none">
                {models.length ? models.map((item) => <option key={item.deployment} value={item.deployment}>{item.deployment}</option>) : <option value="">설정된 모델 없음</option>}
              </Select>
            </Field>
            <Field label="장수" htmlFor="studio-count" hint="1~8장. 한 번의 호출로 만듭니다">
              <Select id="studio-count" name="count" value={String(count)} onChange={(event) => { inputChanged(); setCount(Number(event.target.value)) }} className="!transition-none">
                {COUNTS.map((value) => <option key={value} value={value}>{value}장</option>)}
              </Select>
            </Field>
            <Field label="품질" htmlFor="studio-quality">
              <Select id="studio-quality" name="quality" value={quality} onChange={(event) => { inputChanged(); setQuality(event.target.value) }} className="!transition-none">
                {QUALITY.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </Select>
            </Field>
            <Field label="저장 폴더" htmlFor="studio-folder" hint="media/studio 안에 만들어집니다. 비우면 studio 바로 아래">
              <Input id="studio-folder" name="folder" placeholder="예: 카페-배경" maxLength={60} value={folder} onChange={(event) => { inputChanged(); setFolder(event.target.value) }} className="!transition-none" />
            </Field>
          </div>
          <Alert tone="info">
            예상 <strong className="tnum font-mono">약 {formatDuration(estSec)}</strong> · 출력 토큰 기준 추정{' '}
            <strong className="tnum font-mono">약 ${estUsd.toFixed(2)}</strong> ({count}장 × ${q.perImageUsd.toFixed(3)}). 입력 토큰 등은 별도이며 실제 청구액과 다를 수 있습니다.
          </Alert>
          {unknownResponse ? <p className="text-xs text-muted-foreground">입력을 바꾸면 새 요청이 됩니다. 기존 요청 상태를 먼저 확인하세요.</p> : null}
          {state?.ok ? <p className="text-xs text-muted-foreground">입력은 그대로 유지했습니다. 아래 버튼을 다시 누르면 같은 설정으로 새 유료 작업을 만듭니다.</p> : null}
          <div>
            <Button type="submit" variant="primary" icon={Wand2} disabled={disabled || pending} className="!transition-none">
              {pending ? '요청 확인 중' : unknownResponse ? '같은 요청 다시 확인' : state?.ok ? '같은 설정으로 새 작업 생성' : '생성 시작'}
            </Button>
          </div>
        </fieldset>
      </form>
      <div aria-live="polite">{state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}</div>
    </div>
  )
}
