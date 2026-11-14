'use client'

/**
 * 모자이크할 곳을 사진 위에서 끌어 고른다 (2026-11-14 사용자).
 *
 * 본인이 아닌 이름이 읽혀 격리된 사진을 사람이 보고 — 그대로 쓸 거면 '통과로 되돌리기', 가릴 곳이 있으면 여기서
 * 상자를 그려 모자이크한다. 상자는 사진 크기에 대한 비율(0~1)로 보낸다 — 화면에 줄여 보여 주는 크기와 상관없게.
 * 상자 안은 흐리게 보여 미리 어떻게 가려질지 가늠하게 한다 (실제 모자이크는 서버가 칸 모양으로 만든다).
 */
import { useRef, useState, useTransition, type PointerEvent } from 'react'
import { Grid3x3, Undo2, X } from 'lucide-react'
import { Button } from '@/components/button'
import { Overlay } from '@/components/overlay'
import { ACTION_NETWORK_ERROR } from '@/components/action-notice'
import { mosaicAction, type ActionResult } from './actions'

type Rect = { x: number; y: number; w: number; h: number }

const clamp = (v: number) => Math.min(1, Math.max(0, v))

/** 두 점(비율)에서 상자를 만든다 — 어느 쪽으로 끌어도 같은 상자 */
function rectFrom(a: { x: number; y: number }, b: { x: number; y: number }): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

export function MosaicDialog({
  assetId,
  filename,
  imageUrl,
  reason,
  onDone,
  onClose,
}: {
  assetId: number
  filename: string
  imageUrl: string
  /** 격리 사유 — 어디에 이름이 있는지 적혀 있다 */
  reason: string | null
  onDone: (r: ActionResult) => void
  onClose: () => void
}) {
  const [rects, setRects] = useState<Rect[]>([])
  const [draft, setDraft] = useState<Rect | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, startSave] = useTransition()
  const start = useRef<{ x: number; y: number } | null>(null)
  const area = useRef<HTMLDivElement>(null)

  function point(e: PointerEvent<HTMLDivElement>) {
    const box = area.current!.getBoundingClientRect()
    return { x: clamp((e.clientX - box.left) / box.width), y: clamp((e.clientY - box.top) / box.height) }
  }

  function down(e: PointerEvent<HTMLDivElement>) {
    if (saving || e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = point(e)
    setDraft(null)
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (start.current) setDraft(rectFrom(start.current, point(e)))
  }
  function up(e: PointerEvent<HTMLDivElement>) {
    if (!start.current) return
    const r = rectFrom(start.current, point(e))
    start.current = null
    setDraft(null)
    // 실수로 누른 점은 상자가 아니다
    if (r.w > 0.01 && r.h > 0.01) setRects((prev) => [...prev, r])
  }

  function apply() {
    setError(null)
    startSave(async () => {
      let r: ActionResult
      try { r = await mosaicAction(assetId, rects) } catch { r = { ok: false, message: ACTION_NETWORK_ERROR } }
      if (!r.ok) { setError(r.message); return }
      onDone(r)
    })
  }

  const style = (r: Rect) => ({ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` })

  return (
    <Overlay label={`${filename} 모자이크`} onClose={saving ? () => {} : onClose}>
      <div
        className="flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <p className="text-[15px] font-semibold">가릴 곳을 끌어서 고르세요</p>
          <Button size="sm" variant="ghost" icon={X} disabled={saving} onClick={onClose}>
            닫기
          </Button>
        </div>
        <div className="flex flex-col gap-2 overflow-auto p-3">
          {reason ? <p className="text-xs text-destructive">격리: {reason}</p> : null}
          <div className="flex justify-center">
            <div
              ref={area}
              className="relative cursor-crosshair touch-none select-none"
              onPointerDown={down}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => { start.current = null; setDraft(null) }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- 서명 URL 원본을 그대로 띄운다 */}
              <img
                src={imageUrl}
                alt={filename}
                draggable={false}
                className="block max-h-[68vh] max-w-full rounded-[var(--radius-md)]"
              />
              {rects.map((r, i) => (
                <div
                  key={i}
                  className="absolute border-2 border-white bg-black/20 shadow-[0_0_0_1px_rgba(0,0,0,0.6)] backdrop-blur-md"
                  style={style(r)}
                >
                  <button
                    type="button"
                    aria-label={`${i + 1}번 상자 지우기`}
                    disabled={saving}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => setRects((prev) => prev.filter((_, j) => j !== i))}
                    className="absolute -top-2.5 -right-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/80 text-white"
                  >
                    <X size={12} aria-hidden />
                  </button>
                </div>
              ))}
              {draft ? <div className="pointer-events-none absolute border-2 border-dashed border-white bg-white/10" style={style(draft)} /> : null}
            </div>
          </div>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              icon={Undo2}
              disabled={saving || rects.length === 0}
              onClick={() => setRects((prev) => prev.slice(0, -1))}
            >
              마지막 상자 지우기
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={Grid3x3}
              loading={saving}
              disabled={rects.length === 0}
              onClick={apply}
            >
              {saving ? '모자이크하고 다시 검사하는 중…' : `모자이크 적용${rects.length ? ` (${rects.length}곳)` : ''}`}
            </Button>
          </div>
        </div>
      </div>
    </Overlay>
  )
}
