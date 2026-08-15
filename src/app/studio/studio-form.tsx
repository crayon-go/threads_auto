'use client'

import { useActionState, useCallback, useEffect, useState } from 'react'
import { Dices, Download, Inbox, Wand2 } from 'lucide-react'
import { Alert, Badge } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Input, Select, Textarea } from '@/components/form'
import { AXIS_LABELS, randomVariationPrompt } from '@/lib/services/studio-prompt'
import { SourceTile } from './source-preview'
import {
  pollJob,
  sendSelectedToInbox,
  startGeneration,
  type ActionResult,
  type JobSnapshot,
  type StartResult,
} from './actions'

/** 서버가 조회한 실제 배포 목록. 하드코딩하지 않는다. */
export type ModelOption = { deployment: string; model: string }

/**
 * 품질별 실측값. 화면에 그대로 보여 준다 —
 * 8장을 high 로 누르면 $1.7 와 8분이 든다는 걸 누르기 전에 알아야 한다.
 */
const QUALITY = [
  { value: 'low', label: '저품질 — 빠름', perImageUsd: 0.006, secPerBatch: 45 },
  { value: 'medium', label: '중간', perImageUsd: 0.06, secPerBatch: 80 },
  { value: 'high', label: '고품질 — 얼굴 보존', perImageUsd: 0.211, secPerBatch: 65 },
] as const

const COUNTS = [1, 2, 3, 4, 5, 6, 7, 8]

/**
 * 기본값. 이 화면의 용도가 "같은 사진을 다른 사람이 찍은 것처럼 여러 판 뽑아 고르기" 라서,
 * 한 장씩 확인하는 게 아니라 4장을 한 번에 뽑아 비교하는 쪽이 기본 동선이다.
 */
const DEFAULT_COUNT = 4
/** 기본 모델. 없으면 배포 목록의 첫 번째로 떨어진다. */
const DEFAULT_MODEL = 'gpt-image-2'

/** 폴링 간격. 최소 45초가 걸리는 작업이라 촘촘히 물어볼 이유가 없다. */
const POLL_MS = 3000

export function StudioForm({
  models,
  disabled,
}: {
  models: ModelOption[]
  disabled: boolean
}) {
  const [state, action] = useActionState<StartResult | null, FormData>(startGeneration, null)
  const [quality, setQuality] = useState<string>('high')
  const [count, setCount] = useState(DEFAULT_COUNT)
  const [sourceName, setSourceName] = useState<string | null>(null)
  // 랜덤 버튼으로 채운 프롬프트. 사람이 이어서 고칠 수 있어야 하므로 제어 컴포넌트로 둔다.
  const [prompt, setPrompt] = useState('')
  const [concept, setConcept] = useState<string | null>(null)

  const defaultModel =
    models.find((m) => m.deployment === DEFAULT_MODEL)?.deployment ?? models[0]?.deployment ?? ''

  const q = QUALITY.find((x) => x.value === quality) ?? QUALITY[2]
  // n 은 한 번의 API 호출로 처리되므로 시간이 장수에 비례하지 않는다 (실측).
  // 그래도 장수가 늘면 늘어나므로 배치 기준 시간에 완만한 계수를 곱한다.
  const estSec = Math.round(q.secPerBatch * (1 + (count - 1) * 0.55))
  const estUsd = q.perImageUsd * count

  return (
    <div className="flex flex-col gap-3">
      <form action={action} className="flex flex-col gap-3">
        <Field
          label="원본 이미지"
          htmlFor="studio-image"
          hint="JPG 또는 PNG. 이 사진을 바탕으로 편집합니다. (WEBP 는 Azure 가 받지 않습니다)"
        >
          <input
            id="studio-image"
            name="image"
            type="file"
            accept=".jpg,.jpeg,.png"
            required
            onChange={(e) => setSourceName(e.target.files?.[0]?.name ?? null)}
            className="w-full cursor-pointer rounded-[var(--radius-md)] border border-border bg-card px-2.5 py-2 text-[15px] file:mr-2 file:cursor-pointer file:rounded-[var(--radius-sm)] file:border-0 file:bg-muted file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-foreground"
          />
        </Field>
        {sourceName ? (
          <p className="-mt-2 text-xs text-muted-foreground">
            선택: <span className="font-mono">{sourceName}</span>
          </p>
        ) : null}

        <Field
          label="프롬프트"
          htmlFor="studio-prompt"
          hint={`랜덤 생성은 ${AXIS_LABELS.join(' · ')} 중 하나를 주인공으로 잡고 다른 축을 곁들입니다. 같은 물건·같은 장소라는 조건은 항상 붙습니다.`}
        >
          <Textarea
            id="studio-prompt"
            name="prompt"
            rows={5}
            required
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value)
              setConcept(null) // 손으로 고치면 더 이상 그 컨셉 문장이 아니다
            }}
            placeholder="아래 '랜덤 프롬프트' 를 누르거나, 직접 적으세요."
          />
        </Field>

        <div className="-mt-1 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            icon={Dices}
            size="sm"
            onClick={() => {
              const r = randomVariationPrompt()
              setPrompt(r.prompt)
              setConcept(r.concept)
            }}
          >
            랜덤 프롬프트
          </Button>
          {concept ? (
            <Badge tone="info">컨셉 · {concept}</Badge>
          ) : (
            <span className="text-xs text-muted-foreground">
              누를 때마다 다른 컨셉이 나옵니다. 마음에 안 들면 다시 누르세요.
            </span>
          )}
        </div>

        <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-4">
          <Field label="모델" htmlFor="studio-model" hint="Azure 에 배포된 모델만 나옵니다">
            <Select id="studio-model" name="model" defaultValue={defaultModel}>
              {models.map((m) => (
                <option key={m.deployment} value={m.deployment}>
                  {m.deployment}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="장수" htmlFor="studio-count" hint="1~8장. 한 번의 호출로 만듭니다">
            <Select
              id="studio-count"
              name="count"
              value={String(count)}
              onChange={(e) => setCount(Number(e.target.value))}
            >
              {COUNTS.map((n) => (
                <option key={n} value={n}>
                  {n}장
                </option>
              ))}
            </Select>
          </Field>

          <Field label="품질" htmlFor="studio-quality">
            <Select
              id="studio-quality"
              name="quality"
              value={quality}
              onChange={(e) => setQuality(e.target.value)}
            >
              {QUALITY.map((x) => (
                <option key={x.value} value={x.value}>
                  {x.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="저장 폴더"
            htmlFor="studio-folder"
            hint="media/studio 안에 만들어집니다. 비우면 studio 바로 아래"
          >
            <Input id="studio-folder" name="folder" placeholder="예: 카페-배경" maxLength={60} />
          </Field>
        </div>

        <Alert tone="info">
          예상 <strong className="tnum font-mono">약 {formatDuration(estSec)}</strong> ·{' '}
          <strong className="tnum font-mono">약 ${estUsd.toFixed(2)}</strong> ({count}장 ×{' '}
          <span className="tnum font-mono">${q.perImageUsd.toFixed(3)}</span>) — 실측 기준 추정치이고
          완료 후 실제 비용을 보여 줍니다.
        </Alert>

        <div>
          <SubmitButton icon={Wand2} disabled={disabled}>
            생성 시작
          </SubmitButton>
        </div>
      </form>

      {state && !state.ok ? <Alert tone="danger">{state.message}</Alert> : null}

      {state?.jobId ? <JobPanel jobId={state.jobId} startMessage={state.message} /> : null}
    </div>
  )
}

/**
 * 진행 상황 + 결과 갤러리.
 *
 * 폴링으로 보는 이유: 생성은 응답 밖에서 돌기 때문에 이 컴포넌트는 잡의 현재 상태를
 * 물어볼 수밖에 없다. 대신 페이지를 떠나도 잡은 계속 돌고, 돌아와서 히스토리에서 다시 열 수 있다.
 */
function JobPanel({ jobId, startMessage }: { jobId: number; startMessage: string }) {
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [sendResult, setSendResult] = useState<ActionResult | null>(null)
  const [sending, setSending] = useState(false)
  // 경과 시간을 보여 준다 — 몇 분씩 걸리는 작업에서 "멈췄나" 를 의심하지 않게
  const [elapsed, setElapsed] = useState(0)

  const running = !snapshot || snapshot.status === 'queued' || snapshot.status === 'running'

  useEffect(() => {
    setSnapshot(null)
    setSelected(new Set())
    setSendResult(null)
    setElapsed(0)
  }, [jobId])

  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setElapsed((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [running])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined

    const tick = async () => {
      const snap = await pollJob(jobId).catch(() => null)
      if (!alive) return
      if (snap) {
        setSnapshot(snap)
        // 결과가 나오면 전부 선택해 둔다 — 대개 다 받거나 몇 개만 빼기 때문이다
        if (snap.status === 'done') {
          setSelected((prev) => (prev.size > 0 ? prev : new Set(snap.images.map((i) => i.id))))
        }
        if (snap.status === 'done' || snap.status === 'failed') return
      }
      timer = setTimeout(tick, POLL_MS)
    }
    void tick()

    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [jobId])

  const toggle = useCallback((id: number) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const ids = [...selected]
  const downloadHref = snapshot
    ? `/api/studio/download?job=${snapshot.id}&e=${snapshot.download.expires}&s=${snapshot.download.token}&ids=${ids.join(',')}`
    : '#'

  return (
    <div className="flex flex-col gap-2 rounded-[var(--radius-lg)] border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-semibold">생성 #{jobId}</span>
        {running ? (
          <Badge tone="warn">
            생성 중 · <span className="tnum">{formatDuration(elapsed)}</span> 경과
          </Badge>
        ) : snapshot?.status === 'done' ? (
          <Badge tone="success">완료 {snapshot.images.length}장</Badge>
        ) : (
          <Badge tone="danger">실패</Badge>
        )}
        {snapshot?.outputTokens ? (
          <span className="tnum font-mono text-xs text-muted-foreground">
            실제 ${(snapshot.outputTokens * (30 / 1_000_000)).toFixed(3)}
          </span>
        ) : null}
      </div>

      {running ? (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {startMessage} 이 페이지를 닫아도 진행되며, 다시 열면 아래 히스토리에서 결과를 볼 수 있습니다.
        </p>
      ) : null}

      {snapshot?.status === 'failed' ? (
        <Alert tone="danger">{snapshot.error ?? '알 수 없는 오류입니다.'}</Alert>
      ) : null}

      {snapshot && snapshot.images.length > 0 ? (
        <>
          <p className="text-xs text-muted-foreground">
            저장 위치 <span className="font-mono">{snapshot.outDir}</span> — 첫 칸이 원본이고, 고른
            것만 브라우저로 내려받거나 미디어로 보낼 수 있습니다.
          </p>

          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            <SourceTile source={snapshot.source} />
            {snapshot.images.map((img) => {
              const on = selected.has(img.id)
              return (
                <li key={img.id}>
                  <label
                    className={`flex cursor-pointer flex-col overflow-hidden rounded-[var(--radius-md)] border-2 transition-colors duration-[180ms] ${
                      on ? 'border-[var(--c-accent)]' : 'border-border hover:border-border'
                    }`}
                  >
                    <span className="relative block aspect-square bg-muted">
                      {img.previewUrl ? (
                        /* eslint-disable-next-line @next/next/no-img-element -- 서명 URL, 크기 가변 */
                        <img
                          src={img.previewUrl}
                          alt={img.filename}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="flex h-full items-center justify-center text-xs text-muted-foreground">
                          미리보기를 만들 수 없습니다
                        </span>
                      )}
                      {img.sent ? (
                        <span className="absolute top-1.5 left-1.5">
                          <Badge tone="success" icon={Inbox}>
                            미디어로 보냄
                          </Badge>
                        </span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-2 p-2">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => toggle(img.id)}
                        aria-label={`${img.filename} 선택`}
                        className="h-4 w-4 cursor-pointer accent-[var(--c-primary)]"
                      />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={img.filename}>
                        {img.filename}
                      </span>
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>

          <div className="flex flex-wrap items-center gap-2">
            {/* 여러 장이면 서버가 ZIP 으로 묶어 준다 — download 속성을 여러 번 클릭하는
                방식은 브라우저가 두 번째부터 막는다. */}
            <a
              href={ids.length ? downloadHref : undefined}
              aria-disabled={ids.length === 0}
              className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[var(--radius-md)] border border-transparent bg-accent px-3.5 text-[15px] font-semibold text-on-accent transition-[filter] duration-[180ms] md:min-h-[36px] ${
                ids.length === 0
                  ? 'pointer-events-none opacity-50'
                  : 'cursor-pointer hover:brightness-95'
              }`}
            >
              <Download size={14} aria-hidden />
              {ids.length > 1 ? `${ids.length}장 내려받기 (ZIP)` : '내려받기'}
            </a>

            <Button
              icon={Inbox}
              loading={sending}
              disabled={ids.length === 0}
              title="게시에 쓸 수 있도록 media/inbox 로 복사합니다"
              onClick={async () => {
                setSending(true)
                setSendResult(await sendSelectedToInbox(ids))
                setSending(false)
                const snap = await pollJob(jobId).catch(() => null)
                if (snap) setSnapshot(snap)
              }}
            >
              미디어로 보내기
            </Button>

            <Button
              variant="ghost"
              onClick={() =>
                setSelected(
                  selected.size === snapshot.images.length
                    ? new Set()
                    : new Set(snapshot.images.map((i) => i.id)),
                )
              }
            >
              {selected.size === snapshot.images.length ? '선택 해제' : '전체 선택'}
            </Button>
          </div>

          {sendResult ? (
            <Alert tone={sendResult.ok ? 'success' : 'danger'}>{sendResult.message}</Alert>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** '2분 5초' — 초 단위 숫자를 사람이 읽는 형태로. */
function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}초`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s === 0 ? `${m}분` : `${m}분 ${s}초`
}
