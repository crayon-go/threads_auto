'use client'

import { useActionState, useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { KeyRound, LogIn, MonitorUp, RefreshCw, Send, Sparkles, Trash2 } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Input, Select } from '@/components/form'
import { publishNowAction } from '../posts/actions'
import {
  checkCoupangLoginAction,
  clearCoupangCredentialsAction,
  createCoupangPostAction,
  refreshCoupangReportAction,
  repickCoupangPostAction,
  saveCoupangCredentialsAction,
  type CoupangActionResult,
} from './actions'

function Notice({ result }: { result: CoupangActionResult | null }) {
  if (!result) return null
  return <p className={`text-xs ${result.ok ? 'text-muted-foreground' : 'text-destructive'}`} role="status">{result.message}</p>
}

/** 쿠팡 작업이 뒤에서 도는 동안 3초마다 화면을 새로 읽는다 */
export function RefreshWhileRunning({ running }: { running: boolean }) {
  const router = useRouter()
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => router.refresh(), 3_000)
    return () => clearInterval(timer)
  }, [running, router])
  return null
}

export function CoupangLoginForm({ savedId, running }: { savedId: string | null; running: boolean }) {
  const [state, save] = useActionState(saveCoupangCredentialsAction, null)
  const [result, setResult] = useState<CoupangActionResult | null>(null)
  const [pending, start] = useTransition()
  const run = (fn: () => Promise<CoupangActionResult>) => start(async () => setResult(await fn()))

  return (
    <div className="flex flex-col gap-3">
      <form action={save} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <Field label="아이디 (이메일)" htmlFor="coupang-id">
          <Input id="coupang-id" name="id" type="email" autoComplete="off" defaultValue={savedId ?? ''} required />
        </Field>
        <Field label="비밀번호" htmlFor="coupang-password">
          <Input id="coupang-password" name="password" type="password" autoComplete="new-password"
            placeholder={savedId ? '저장됨 — 바꿀 때만 입력' : ''} required />
        </Field>
        <SubmitButton variant="secondary" icon={KeyRound}>저장</SubmitButton>
      </form>
      <Notice result={state} />
      {savedId ? (
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" icon={LogIn} loading={pending} disabled={running}
            title="화면 밖에 쿠팡 창을 열어 로그인되는지 확인합니다"
            onClick={() => run(() => checkCoupangLoginAction(false))}>
            로그인 확인
          </Button>
          <Button size="sm" icon={MonitorUp} disabled={pending || running}
            title="캡차나 추가 인증이 뜰 때 — 이 Mac 에 쿠팡 창을 띄워 직접 마칩니다 (최대 3분)"
            onClick={() => run(() => checkCoupangLoginAction(true))}>
            직접 로그인
          </Button>
          <Button size="sm" variant="ghost" icon={Trash2} disabled={pending || running}
            onClick={() => { if (window.confirm('쿠팡 로그인 정보를 지울까요?')) run(clearCoupangCredentialsAction) }}>
            지우기
          </Button>
        </div>
      ) : null}
      <Notice result={result} />
    </div>
  )
}

export function CoupangCreateForm({ ready, running }: { ready: boolean; running: boolean }) {
  const [state, create] = useActionState(createCoupangPostAction, null)
  return (
    <form action={create} className="flex flex-col gap-3">
      <Field label="검색어 (선택)" htmlFor="coupang-keyword" hint="비우면 AI 가 지금 잘 팔릴 상품을 고릅니다">
        <Input id="coupang-keyword" name="keyword" maxLength={30} placeholder="예: 자동 장우산" />
      </Field>
      <div className="grid gap-3 sm:grid-cols-[180px_auto] sm:items-end sm:justify-between">
        <Field label="방향" htmlFor="coupang-angle">
          <Select id="coupang-angle" name="angle" defaultValue="auto">
            <option value="auto">자동</option>
            <option value="crew">승무원 경험</option>
            <option value="daily">일상</option>
            <option value="fashion">패션</option>
          </Select>
        </Field>
        <SubmitButton variant="primary" icon={Sparkles} disabled={!ready || running}>쿠팡글 만들기</SubmitButton>
      </div>
      <Notice result={state} />
    </form>
  )
}

/** 목록 한 줄의 버튼 — 올리기 전이면 바로 게시·다른 상품으로 */
export function CoupangRowActions({ id, revision, canPublish, canRepick, running }: {
  id: number; revision: number; canPublish: boolean; canRepick: boolean; running: boolean
}) {
  const router = useRouter()
  const [result, setResult] = useState<CoupangActionResult | null>(null)
  const [pending, start] = useTransition()
  const [keyword, setKeyword] = useState('')
  const [repicking, setRepicking] = useState(false)
  const run = (fn: () => Promise<CoupangActionResult>) => start(async () => { setResult(await fn()); router.refresh() })

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-1.5">
        {canPublish ? (
          <Button size="sm" variant="primary" icon={Send} loading={pending} disabled={running}
            title="승인하고 바로 올립니다. 올라가면 대가성 문구와 링크 이어쓰기가 바로 달립니다"
            onClick={() => { if (window.confirm('이 쿠팡글을 지금 Threads 에 올릴까요?')) run(() => publishNowAction(id, revision)) }}>
            바로 게시
          </Button>
        ) : null}
        {canRepick ? (
          <Button size="sm" icon={RefreshCw} disabled={pending || running} onClick={() => setRepicking((v) => !v)}>
            다른 상품으로
          </Button>
        ) : null}
      </div>
      {repicking ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Input aria-label="검색어 (선택)" className="max-w-[220px]" maxLength={30} placeholder="검색어 (비우면 AI 가)"
            value={keyword} onChange={(e) => setKeyword(e.target.value)} />
          <Button size="sm" variant="primary" icon={Sparkles} loading={pending} disabled={running}
            onClick={() => { setRepicking(false); run(() => repickCoupangPostAction(id, keyword)) }}>
            다시 고르기
          </Button>
        </div>
      ) : null}
      {result && !result.ok ? <Alert tone="danger">{result.message}</Alert> : <Notice result={result} />}
    </div>
  )
}

export function RefreshReportButton({ running, ready }: { running: boolean; ready: boolean }) {
  const [result, setResult] = useState<CoupangActionResult | null>(null)
  const [pending, start] = useTransition()
  return (
    <span className="flex items-center gap-2">
      {result && !result.ok ? <span className="text-xs text-destructive">{result.message}</span> : null}
      <Button size="sm" icon={RefreshCw} loading={pending} disabled={running || !ready}
        title="쿠팡파트너스 리포트에서 최근 30일 실적을 받아 옵니다. 매일 09:30 에도 자동으로 받습니다"
        onClick={() => start(async () => setResult(await refreshCoupangReportAction()))}>
        실적 새로 받기
      </Button>
    </span>
  )
}
