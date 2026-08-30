'use client'

/**
 * 게시 전 사진 검사 패널.
 *
 * 폴더 세 개(inbox → ready / blocked)를 화면에 그대로 적어 둔다 — Finder 로 파일을
 * 넣고 빼는 사람에게 "지금 이 사진이 어디 있고 왜 거기 있는지" 가 보여야 한다.
 *
 * 검사·분류는 요청 밖(백그라운드)에서 돌아 서버가 화면을 밀어 줄 수 없다. 그래서
 * 돌고 있는 동안만 진행 상황을 폴링해 "12/255" 를 그리고, 끝난 것을 감지하면
 * router.refresh() 로 서버 컴포넌트 숫자(탭 개수·카테고리 칩)까지 다시 그린다.
 */
import { useRouter } from 'next/navigation'
import { useEffect, useState, useTransition } from 'react'
import { Ban, ScanEye, Tags } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import {
  bulkProgress,
  cancelCategorize,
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
}) {
  const router = useRouter()
  const [result, setResult] = useState<ActionResult | null>(null)
  const [starting, start] = useTransition()
  const [progress, setProgress] = useState<BulkProgress | null>(null)

  // 폴링 결과가 서버 렌더 시점의 props 보다 최신이다 — 있으면 그쪽을 믿는다
  const catRunning = progress ? progress.categorize.running : categorizing
  const screenRunning = progress ? progress.screen.running : running
  const anyRunning = catRunning || screenRunning

  useEffect(() => {
    if (!anyRunning) return
    let alive = true
    const tick = async () => {
      const p = await bulkProgress().catch(() => null)
      if (!alive || !p) return
      setProgress(p)
      // 끝났다 — 서버 컴포넌트를 다시 그려 개수·탭·버튼 상태를 맞춘다
      if (!p.categorize.running && !p.screen.running) router.refresh()
    }
    tick()
    const id = setInterval(tick, 1500)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [anyRunning, router])

  // 시작 액션 뒤 곧바로 한 번 물어 폴링이 걸리게 한다 (props 는 새로고침 전까지 옛값이다)
  function runAndTrack(fn: () => Promise<ActionResult>) {
    start(async () => {
      setResult(await fn())
      setProgress(await bulkProgress().catch(() => null))
    })
  }

  const cat = progress?.categorize
  const catLabel = catRunning
    ? cat && cat.total > 0
      ? `분류 중 ${cat.done + cat.failed}/${cat.total}장`
      : '분류 중…'
    : `카테고리 없음 ${uncategorized}장 분류`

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
                  variant="ghost"
                  icon={Tags}
                  loading={starting}
                  disabled={!claudeReady || catRunning}
                  title="인물 없는 사진 중 카테고리가 비어 있는 것을 AI 가 채웁니다. 인물 유무는 폴더로만 정해지고 AI 가 손대지 않습니다"
                  onClick={() => runAndTrack(categorizeAll)}
                >
                  {catLabel}
                </Button>
                {catRunning ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={Ban}
                    title="분류를 멈춥니다. 이미 매겨진 분류는 남습니다"
                    onClick={() => runAndTrack(cancelCategorize)}
                  >
                    취소
                  </Button>
                ) : null}
              </>
            ) : null}
            <Button
              size="sm"
              icon={ScanEye}
              loading={starting}
              disabled={pending === 0 || !claudeReady || screenRunning}
              onClick={() => runAndTrack(screenAll)}
            >
              {screenRunning
                ? `검사 중… 남은 ${progress?.screen.remaining ?? pending}장`
                : pending === 0
                  ? '검사 대기 없음'
                  : `미검사 ${pending}장 검사`}
            </Button>
          </div>
        }
      >
        게시 전 사진 검사
      </CardTitle>

      <div className="flex flex-col gap-2 text-[15px]">
        <p className="text-muted-foreground">
          사진을 <code className="font-mono">media/inbox</code>(인물 없음)나{' '}
          <code className="font-mono">media/inbox_person</code>(인물)에 넣으면 매일 새벽 03:40 에 한
          번 검사해서, 통과한 것만 <code className="font-mono">media/ready</code> 로 옮겨 게시에
          씁니다. 걸린 사진은 <code className="font-mono">media/blocked</code> 로 격리되고 지워지지
          않습니다. 검사 때 인물 없는 사진의 카테고리(동물·풍경·음식 등)도 함께 매겨집니다.
        </p>
        <p className="text-muted-foreground">
          보는 것은 두 가지입니다 — <strong>대한항공이 아닌 항공사 승무복</strong>, 그리고{' '}
          <strong>본인이 아닌 이름이 읽히는 것</strong>(명찰·신분증·다른 계정 워터마크). 브랜드
          로고, 차량 번호판, 술, 얼굴은 막지 않습니다. 애매하면 통과시키고, 잘못 막힌 사진은
          카드에서 되돌릴 수 있습니다.
        </p>

        {!claudeReady ? (
          <Alert tone="warn" title="Claude 키가 없어 검사가 동작하지 않습니다">
            검사가 불가능한 동안 사진은 <strong>검사 없이</strong> 게시에 쓰입니다 — 검사 때문에
            게시가 멈추지 않게 한 선택입니다. 사진 내용은 승인 큐에서 직접 확인하세요.
          </Alert>
        ) : !enabled ? (
          <Alert tone="warn" title="설정에서 사진 검사가 꺼져 있습니다">
            새로 넣은 사진이 검사 없이 게시 풀로 들어갑니다. 설정 화면에서 다시 켤 수 있습니다.
          </Alert>
        ) : blocked > 0 ? (
          <Alert tone="danger" title={`격리된 사진이 ${blocked}장 있습니다`}>
            라이브러리의 &lsquo;격리&rsquo; 탭에서 사유를 확인하세요. 잘못 막힌 것은 &lsquo;통과로
            되돌리기&rsquo;, 올리면 안 되는 것은 &lsquo;삭제&rsquo; 를 누르면 됩니다.
          </Alert>
        ) : null}

        {result ? <Alert tone={result.ok ? 'success' : 'danger'}>{result.message}</Alert> : null}
      </div>
    </Card>
  )
}
