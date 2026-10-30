'use client'

/**
 * 운영 스위치. 예전에는 .env.local 을 고치고 서버를 재시작해야 했다.
 * 고르는 즉시 저장하고 반영한다 — 별도 저장 버튼이 없다 (터널 주소만 입력 후 저장).
 */
import { useState, useTransition, type ReactNode } from 'react'
import { Cloud, FlaskConical, ImageIcon, Power, Save } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { ChoiceGroup, Input, Switch } from '@/components/form'
import { updateOperationAction, type ActionResult, type OperationPatch } from './actions'

export type OperationState = {
  schedulerOn: boolean
  threadsMock: boolean
  mediaHost: 'r2' | 'tunnel'
  publicBaseUrl: string
  imageProvider: 'ftllab' | 'azure'
  imageDefault: 'gpt-image-2.5-sunburst' | 'gpt-image-2.5-flare'
}

const DEPLOYMENT_ORDER = {
  'gpt-image-2.5-sunburst': 'gpt-image-2.5-sunburst,gpt-image-2.5-flare',
  'gpt-image-2.5-flare': 'gpt-image-2.5-flare,gpt-image-2.5-sunburst',
} as const

export function OperationPanel({ initial }: { initial: OperationState }) {
  const [state, setState] = useState(initial)
  const [tunnelUrl, setTunnelUrl] = useState(initial.publicBaseUrl)
  const [result, setResult] = useState<ActionResult | null>(null)
  const [pending, startTransition] = useTransition()

  function save(patch: OperationPatch, next: Partial<OperationState>) {
    const previous = state
    setState((s) => ({ ...s, ...next }))
    startTransition(async () => {
      try {
        const r = await updateOperationAction(patch)
        setResult(r)
        if (!r.ok) setState(previous)
      } catch {
        setState(previous)
        setResult({ ok: false, message: '저장 응답을 확인하지 못했습니다. 새로고침해 현재 상태를 확인하세요.' })
      }
    })
  }

  return (
    <Card as="section">
      <CardTitle icon={Power}>운영</CardTitle>
      <ul className="flex flex-col divide-y divide-border">
        <Row icon={Power} title="스케줄러" sub={state.schedulerOn ? '켜짐 · 예약·글 생성·게시·사진 준비가 자동으로 돕니다' : '꺼짐 · 아무것도 자동으로 돌지 않습니다'}>
          <Switch
            label="스케줄러"
            checked={state.schedulerOn}
            disabled={pending}
            onChange={(on) => {
              if (on && !window.confirm('스케줄러를 켜면 글 생성·사진 변형이 자동으로 돌고 비용이 발생합니다. 켤까요?')) return
              save({ scheduler_enabled: on }, { schedulerOn: on })
            }}
          />
        </Row>

        <Row icon={FlaskConical} title="Threads 게시">
          <ChoiceGroup
            name="threads_mock"
            label="Threads 게시"
            hideLabel
            value={state.threadsMock ? 'mock' : 'real'}
            disabled={pending}
            onChange={(value) => {
              const mock = value === 'mock'
              if (!mock && !window.confirm('실제 게시로 바꾸면 승인된 글이 Threads 에 올라갑니다. 바꿀까요?')) return
              save({ threads_mock: mock }, { threadsMock: mock })
            }}
            options={[
              { value: 'real', label: '실제 게시' },
              { value: 'mock', label: '모의 모드' },
            ]}
          />
        </Row>

        <Row icon={Cloud} title="사진 공개 방식">
          <div className="flex flex-col gap-2">
            <ChoiceGroup
              name="media_host"
              label="사진 공개 방식"
              hideLabel
              value={state.mediaHost}
              disabled={pending}
              onChange={(value) => save({ media_host: value }, { mediaHost: value })}
              options={[
                { value: 'r2', label: 'Cloudflare R2' },
                { value: 'tunnel', label: '터널' },
              ]}
            />
            {state.mediaHost === 'tunnel' ? (
              <form
                className="flex flex-wrap gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  save({ public_base_url: tunnelUrl }, { publicBaseUrl: tunnelUrl })
                }}
              >
                <Input
                  aria-label="터널 주소"
                  value={tunnelUrl}
                  onChange={(e) => setTunnelUrl(e.target.value)}
                  placeholder="https://xxxx.trycloudflare.com"
                  className="min-w-0 flex-1 font-mono md:max-w-[360px]"
                  disabled={pending}
                />
                <Button type="submit" icon={Save} disabled={pending || tunnelUrl.trim() === state.publicBaseUrl}>저장</Button>
              </form>
            ) : null}
          </div>
        </Row>

        <Row icon={ImageIcon} title="사진 변형 AI">
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <ChoiceGroup
              name="image_provider"
              label="경로"
              value={state.imageProvider}
              disabled={pending}
              onChange={(value) => save({ image_provider: value }, { imageProvider: value })}
              options={[
                { value: 'ftllab', label: 'FTL Lab 게이트웨이' },
                { value: 'azure', label: 'Azure 직접' },
              ]}
            />
            {state.imageProvider === 'ftllab' ? (
              <ChoiceGroup
                name="image_default"
                label="기본 모델"
                value={state.imageDefault}
                disabled={pending}
                onChange={(value) => save({ image_deployments: DEPLOYMENT_ORDER[value] }, { imageDefault: value })}
                options={[
                  { value: 'gpt-image-2.5-sunburst', label: 'sunburst' },
                  { value: 'gpt-image-2.5-flare', label: 'flare' },
                ]}
              />
            ) : null}
          </div>
        </Row>
      </ul>
      {result ? <div className="mt-2"><Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert></div> : null}
    </Card>
  )
}

function Row({ icon: Icon, title, sub, children }: { icon: LucideIcon; title: string; sub?: string; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5 first:pt-0 last:pb-0">
      <span className="flex min-w-[180px] items-start gap-2">
        <Icon size={16} aria-hidden className="mt-[3px] shrink-0 text-primary" />
        <span>
          <span className="block text-[15px] font-medium">{title}</span>
          {sub ? <span className="block text-xs text-muted-foreground">{sub}</span> : null}
        </span>
      </span>
      {children}
    </li>
  )
}
