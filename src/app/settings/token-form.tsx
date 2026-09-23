'use client'

import { useRef, useState, useTransition } from 'react'
import { KeyRound, LogIn, RefreshCw, RotateCcw, Save, Trash2 } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field, Input } from '@/components/form'
import type { ActionResult } from './actions'
import {
  clearTokenAction,
  refreshProfileAction,
  refreshTokenAction,
  saveTokenAction,
} from './token-actions'

export function TokenForm({
  hasToken,
  refreshable,
  refreshDisabledReason,
  mock,
  metaAppReady,
  redirectUri,
  /** 콜백 라우트가 쿼리로 넘긴 결과 */
  initialMessage,
}: {
  hasToken: boolean
  refreshable: boolean
  refreshDisabledReason: string | null
  mock: boolean
  metaAppReady: boolean
  redirectUri: string | null
  initialMessage: ActionResult | null
}) {
  const [pending, startTransition] = useTransition()
  const [shown, setShown] = useState<ActionResult | null>(initialMessage)
  const [confirmClear, setConfirmClear] = useState(false)
  const intent = useRef(0)
  let validRedirectUri = false
  try {
    validRedirectUri = Boolean(redirectUri?.startsWith('https://') && new URL(redirectUri).hostname)
  } catch { /* An invalid redirect URI must not enable OAuth. */ }
  const oauthReady = !mock && metaAppReady && validRedirectUri

  async function execute(fn: () => Promise<ActionResult>) {
    if (mock) return
    const current = ++intent.current
    setShown(null)
    let result: ActionResult
    try { result = await fn() }
    catch { result = { ok: false, message: '토큰 작업 응답을 확인하지 못했습니다. 현재 연결 상태를 먼저 확인하고 바로 반복 요청하지 마세요.' } }
    if (current !== intent.current) return
    setShown(result)
    setConfirmClear(false)
  }

  function run(fn: () => Promise<ActionResult>) {
    startTransition(async () => {
      await execute(fn)
    })
  }

  return (
    <div className="flex flex-col gap-3">
      {mock ? <Alert tone="info">모의 모드에서는 실제 토큰 설정을 변경하지 않습니다.</Alert> : null}
      <form action={(data) => execute(() => saveTokenAction(null, data))} className="flex flex-col gap-2">
        <Field
          label={hasToken ? '토큰 교체' : '액세스 토큰 붙여넣기'}
          htmlFor="token"
          hint="Meta 앱 대시보드 → Threads API → Settings → User Token Generator 에서 발급합니다. (docs/SETUP_META.md)"
        >
          <Input
            id="token"
            name="token"
            type="password"
            disabled={mock}
            autoComplete="off"
            spellCheck={false}
            placeholder="TH..."
            className="font-mono"
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <SubmitButton icon={Save} disabled={mock}>토큰 저장</SubmitButton>

          {hasToken ? (
            <>
              <Button
                type="button"
                icon={RefreshCw}
                loading={pending}
                onClick={() => run(refreshTokenAction)}
                disabled={mock || !refreshable}
                title={
                  mock ? '모의 모드에서는 실제 토큰 설정을 변경하지 않습니다.' : refreshable
                    ? '만료일을 60일 뒤로 연장합니다'
                    : refreshDisabledReason ?? undefined
                }
              >
                지금 갱신
              </Button>
              <Button
                type="button"
                icon={RotateCcw}
                loading={pending}
                onClick={() => run(refreshProfileAction)}
                disabled={mock}
              >
                계정 정보 새로고침
              </Button>
              {confirmClear ? (
                <Button
                  type="button"
                  variant="destructive"
                  icon={Trash2}
                  loading={pending}
                  onClick={() => run(clearTokenAction)}
                  disabled={mock}
                >
                  정말 삭제
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  icon={Trash2}
                  onClick={() => setConfirmClear(true)}
                  disabled={mock}
                >
                  토큰 삭제
                </Button>
              )}
            </>
          ) : null}
        </div>
      </form>
      {!mock && refreshDisabledReason ? (
        <p className="text-xs text-muted-foreground">{refreshDisabledReason}</p>
      ) : null}

      {shown ? <Alert tone={shown.ok ? 'success' : 'danger'}>{shown.message}</Alert> : null}

      <div className="rounded-[var(--radius-md)] border border-border bg-muted p-2.5">
        <p className="flex items-center gap-1.5 text-[15px] font-medium">
          <KeyRound size={14} aria-hidden />
          OAuth로 연결 (선택)
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {metaAppReady && validRedirectUri ? (
            <>
              Meta 대시보드에 등록한 Redirect URI 와{' '}
              <code className="font-mono">{redirectUri}</code> 가 한 글자도 다르지 않아야 합니다.
              HTTPS 로 접속한 상태여야 하므로 <code className="font-mono">npm run dev:https</code>{' '}
              로 실행하세요.
            </>
          ) : (
            <>
              <code className="font-mono">.env.local</code> 의{' '}
              <code className="font-mono">META_APP_ID</code> /{' '}
              <code className="font-mono">META_APP_SECRET</code> 와 유효한 HTTPS{' '}
              <code className="font-mono">THREADS_REDIRECT_URI</code> 를 채우면 사용할 수 있습니다.
              토큰 붙여넣기만으로도 모든 기능이 동작하므로 필수는 아닙니다.
            </>
          )}
        </p>
        <div className="mt-2">
          {/* 라우트 핸들러가 state 쿠키를 심고 리다이렉트한다 */}
          <a
            href={oauthReady ? '/api/token/start' : undefined}
            className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-3.5 text-[15px] font-semibold transition-colors duration-[180ms] hover:bg-muted md:min-h-[36px] ${
              oauthReady ? 'cursor-pointer' : 'pointer-events-none opacity-50'
            }`}
            aria-disabled={!oauthReady}
          >
            <LogIn size={14} aria-hidden />
            Threads 계정으로 연결
          </a>
        </div>
      </div>
    </div>
  )
}
