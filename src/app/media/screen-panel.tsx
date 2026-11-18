'use client'

/**
 * 게시 전 사진 검사 패널.
 *
 * 검사 판정과 파일 보관은 별개다. 판정은 파일을 옮기거나 지우지 않는다. 파일은 삭제함을 비울 때만 지운다.
 *
 * 검사·분류는 요청 밖(백그라운드)에서 돌아 서버가 화면을 밀어 줄 수 없다. 그래서
 * 돌고 있는 동안만 진행 상황을 폴링해 "12/255" 를 그리고, 끝난 것을 감지하면
 * router.refresh() 로 서버 컴포넌트 숫자(탭 개수·카테고리 칩)까지 다시 그린다.
 */
import { useDashboardRefresh } from '@/components/dashboard-refresh'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Ban, ScanEye, Tags } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { useDashboardStatus } from '@/components/dashboard-status'
import { useStatusPoll } from '@/components/use-status-poll'
import {
  cancelCategorize,
  cancelScreenAll,
  categorizeAll,
  screenAll,
  type ActionResult,
  type BulkProgress,
} from './actions'

export function ScreenPanel({
  pending,
  blocked,
  enabled,
  claudeReady,
  running,
  uncategorized,
  categorizing,
  autoTime,
  stopped: stoppedProp = null,
}: {
  pending: number
  blocked: number
  /** 설정의 media_screen_enabled */
  enabled: boolean
  claudeReady: boolean
  /** 전체 검사가 지금 백그라운드로 돌고 있는지 */
  running: boolean
  /** 검사는 끝났는데 카테고리가 비어 있는, 인물 없는 사진 수 */
  uncategorized: number
  categorizing: boolean
  /** 사진 자동 검사 시각. 꺼져 있으면 null */
  autoTime?: string | null
  /** 지난 전체 검사가 끝나지 못하고 멈춘 이유 (Bedrock 과부하 등) */
  stopped?: string | null
}) {
  const refresh = useDashboardRefresh()
  const read = useDashboardStatus()
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const [result, setResult] = useState<ActionResult | null>(null)
  const [starting, start] = useTransition()
  const [progress, setProgress] = useState<BulkProgress | null>(null)

  // 폴링 결과가 서버 렌더 시점의 props 보다 최신이다 — 있으면 그쪽을 믿는다
  const catRunning = progress ? progress.categorize.running : categorizing
  const screenRunning = progress ? progress.screen.running : running
  const anyRunning = catRunning || screenRunning

  useStatusPoll(anyRunning, 1500, async () => {
    const p = await read<BulkProgress>('bulk').catch(() => null)
    if (!alive.current || !p) return
    setProgress(p)
    // 끝났다 — 서버 컴포넌트를 다시 그려 개수·탭·버튼 상태를 맞춘다
    if (!p.categorize.running && !p.screen.running) refresh()
  })

  // 시작 액션 뒤 곧바로 한 번 물어 폴링이 걸리게 한다 (props 는 새로고침 전까지 옛값이다)
  function runAndTrack(fn: () => Promise<ActionResult>) {
    start(async () => {
      // 진행은 상자가 보여 준다 — 알림은 실패만
      const r = await fn()
      setResult(r.ok ? null : r)
      setProgress(await read<BulkProgress>('bulk').catch(() => null))
    })
  }

  const cat = progress?.categorize
  const screen = progress?.screen
  const stopped = screen ? (screen.running ? null : screen.stopped) : stoppedProp
  const waitMin = screen?.waitingUntil
    ? Math.max(1, Math.ceil((Date.parse(screen.waitingUntil) - Date.now()) / 60_000))
    : null
  const catLabel = catRunning
    ? cat && cat.total > 0
      ? `분류 중 ${cat.done + cat.failed}/${cat.total}장`
      : '분류 중…'
    : `카테고리·지역·인원·글자 ${uncategorized}장 분류`

  return (
    <Card as="section">
      <CardTitle
        icon={ScanEye}
        action={
          <div className="flex flex-wrap gap-1.5">
            {uncategorized > 0 || catRunning ? (
              <>
                <Button
                  size="sm"
                  // 흰 바탕에 테두리 없이 두었더니 버튼인 줄 몰랐다 (2026-11-18 사용자) — 테두리 있는 버튼으로
                  variant="secondary"
                  icon={Tags}
                  loading={starting}
                  disabled={!claudeReady || catRunning}
                  title="카테고리·지역(인물 사진은 인원·글자도)이 비었거나 나누기 전 카테고리인 것을 AI 가 채웁니다. 이미 매긴 값은 덮지 않습니다"
                  onClick={() => runAndTrack(categorizeAll)}
                >
                  {catLabel}
                </Button>
                {catRunning ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Ban}
                    title="분류를 멈춥니다. 이미 매겨진 분류는 남습니다"
                    onClick={() => runAndTrack(cancelCategorize)}
                  >
                    취소
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        }
      >
        게시 전 사진 검사
      </CardTitle>

      <div className="flex flex-col gap-2 text-[15px]">
        {/* 검사를 안 하면 사진이 글에 안 쓰이고 카테고리도 비어 있다 — 버튼이 제목 옆에 작게 있어 못 보고 지나쳤다 */}
        {pending > 0 || screenRunning ? (
          <div className="flex flex-col gap-2 rounded-[var(--radius-md)] border-2 p-3"
            style={{ borderColor: 'var(--status-pending)', background: 'color-mix(in srgb, var(--status-pending) 10%, var(--c-card))' }}>
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="tnum font-semibold">
                  {screenRunning && screen
                    ? `${screen.cancelling ? '멈추는 중' : waitMin ? 'Bedrock 과부하 — 쉬는 중' : '검사 중'} — ${screen.done} / ${screen.total}장`
                    : screenRunning ? '검사 중…' : `검사 대기 ${pending}장`}
                  {screenRunning && screen?.failed ? <span className="ml-2 text-xs font-normal text-destructive">실패 {screen.failed}장 (다음에 다시 봅니다)</span> : null}
                </p>
                {stopped && !screenRunning ? <p className="text-xs text-destructive">{stopped}</p> : null}
                <p className="text-xs text-muted-foreground">
                  {screenRunning && waitMin
                    ? `${waitMin}분 뒤 이어서 검사합니다.`
                    : screenRunning
                    ? '다시 누르면 멈춥니다. 지금 보내 둔 몇 장만 마저 받고, 검사한 사진은 그대로 남습니다.'
                    : '검사를 마친 사진만 글에 쓰이고, 인물 없는 사진은 이때 카테고리가 매겨집니다. 사진마다 Claude 비용이 듭니다.'}
                </p>
              </div>
              {screenRunning ? (
                <Button
                  variant="secondary"
                  icon={Ban}
                  loading={starting || Boolean(screen?.cancelling)}
                  disabled={Boolean(screen?.cancelling)}
                  onClick={() => runAndTrack(cancelScreenAll)}
                >
                  {screen?.cancelling ? '멈추는 중…' : '검사 취소'}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  icon={ScanEye}
                  loading={starting}
                  disabled={pending === 0 || !claudeReady}
                  onClick={() => runAndTrack(screenAll)}
                >
                  {`미검사 ${pending}장 검사`}
                </Button>
              )}
            </div>
            {screenRunning && screen && screen.total > 0 ? (
              <div className="h-2 overflow-hidden rounded-full bg-border" aria-hidden>
                <div className="h-full rounded-full bg-primary transition-[width] duration-500"
                  style={{ width: `${Math.min(100, Math.round((screen.done / screen.total) * 100))}%` }} />
              </div>
            ) : null}
          </div>
        ) : null}
        <p className="text-muted-foreground">
          {autoTime ? `매일 ${autoTime} 자동 검사` : '자동 검사 꺼짐 — 버튼으로 검사'} · <strong>다른 항공사 승무복</strong>, <strong>본인 아닌 이름</strong>이 보이면 격리합니다.
        </p>

        {!claudeReady ? (
          <Alert tone="warn" title="Claude 키가 없어 검사가 동작하지 않습니다">
            자동 내용 검사를 건너뜁니다. 그래도 사진 게시에는 검증된 변형본이 필요합니다.
            사진 내용은 승인 큐에서 직접 확인하세요.
          </Alert>
        ) : !enabled ? (
          <Alert tone="warn" title="설정에서 사진 검사가 꺼져 있습니다">
            자동 내용 검사를 건너뜁니다. 검증된 변형본만 게시하는 규칙은 유지됩니다. 설정에서 다시 켤 수 있습니다.
          </Alert>
        ) : blocked > 0 ? (
          <Alert tone="danger" title={`격리된 사진이 ${blocked}장 있습니다`}>
            라이브러리의 &lsquo;격리&rsquo; 탭에서 사유를 확인하세요. 잘못 막힌 것은 &lsquo;통과로
            되돌리기&rsquo;, 쓰지 않을 사진은 &lsquo;완전 삭제&rsquo; 를 누르세요. 원본 파일까지 바로 지워집니다.
          </Alert>
        ) : null}

        {result ? <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert> : null}
      </div>
    </Card>
  )
}
