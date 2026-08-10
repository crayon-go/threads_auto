'use client'

import { useActionState, useState, useTransition } from 'react'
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
  metaAppReady,
  redirectUri,
  /** 콜백 라우트가 쿼리로 넘긴 결과 */
  initialMessage,
}: {
  hasToken: boolean
  refreshable: boolean
  metaAppReady: boolean
  redirectUri: string | null
  initialMessage: ActionResult | null
}) {
  const [state, action] = useActionState<ActionResult | null, FormData>(saveTokenAction, null)
  const [pending, startTransition] = useTransition()
  const [manual, setManual] = useState<ActionResult | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  // 사용자가 마지막으로 만든 결과를 우선 보여 준다
  const shown = manual ?? state ?? initialMessage

  function run(fn: () => Promise<ActionResult>) {
    startTransition(async () => {
      setManual(await fn())
      setConfirmClear(false)
    })
  }

  return (
    <div className="flex flex-col gap-3">
      <form action={action} className="flex flex-col gap-2">
        <Field
          label={hasToken ? '토큰 교체' : '액세스 토큰 붙여넣기'}
          htmlFor="token"
          hint="Meta 앱 대시보드 → Threads API → Settings → User Token Generator 에서 발급합니다. (docs/SETUP_META.md)"
        >
          <Input
            id="token"
            name="token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="TH..."
            className="font-mono"
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <SubmitButton icon={Save}>토큰 저장</SubmitButton>

          {hasToken ? (
            <>
              <Button
                type="button"
                icon={RefreshCw}
                loading={pending}
                onClick={() => run(refreshTokenAction)}
                disabled={!refreshable}
                title={
                  refreshable
                    ? '만료일을 60일 뒤로 연장합니다'
                    : '발급 후 24시간이 지나야 갱신할 수 있습니다'
                }
              >
                지금 갱신
              </Button>
              <Button
                type="button"
                icon={RotateCcw}
                loading={pending}
                onClick={() => run(refreshProfileAction)}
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
                >
                  정말 삭제
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  icon={Trash2}
                  onClick={() => setConfirmClear(true)}
                >
                  토큰 삭제
                </Button>
              )}
            </>
          ) : null}
        </div>
      </form>

      {shown ? <Alert tone={shown.ok ? 'success' : 'danger'}>{shown.message}</Alert> : null}

      <div className="rounded-[var(--radius-md)] border border-border bg-muted p-2.5">
        <p className="flex items-center gap-1.5 text-[15px] font-medium">
          <KeyRound size={14} aria-hidden />
          OAuth로 연결 (선택)
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {metaAppReady ? (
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
              <code className="font-mono">META_APP_SECRET</code> 를 채우면 사용할 수 있습니다.
              토큰 붙여넣기만으로도 모든 기능이 동작하므로 필수는 아닙니다.
            </>
          )}
        </p>
        <div className="mt-2">
          {/* 라우트 핸들러가 state 쿠키를 심고 리다이렉트한다 */}
          <a
            href="/api/token/start"
            className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[var(--radius-md)] border border-border bg-card px-3.5 text-[15px] font-semibold transition-colors duration-[180ms] hover:bg-muted md:min-h-[36px] ${
              metaAppReady ? 'cursor-pointer' : 'pointer-events-none opacity-50'
            }`}
            aria-disabled={!metaAppReady}
          >
            <LogIn size={14} aria-hidden />
            Threads 계정으로 연결
          </a>
        </div>
      </div>
    </div>
  )
}
