'use client'

/**
 * 미디어 메뉴 머리의 '사진 자동 변형' 스위치 (2026-11-17 사용자).
 * 켜고 끄기, 간격(최소~최대 분, 매번 그 사이 초 단위 무작위), 쉬지 않고 차례대로.
 * 끄면 스케줄러만 멈춘다 — 사진 카드의 변형 버튼은 계속 쓸 수 있다.
 */
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Wand2 } from 'lucide-react'
import { Switch } from '@/components/form'
import { updateOperationAction, type OperationPatch } from '../settings/actions'

export function VariationAuto({ on, continuous, gapMin, gapMax, next }: {
  on: boolean
  continuous: boolean
  gapMin: number
  gapMax: number
  next: string | null
}) {
  const router = useRouter()
  const [enabled, setEnabled] = useState(on)
  const [nonstop, setNonstop] = useState(continuous)
  const [lo, setLo] = useState(String(gapMin))
  const [hi, setHi] = useState(String(gapMax))
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  function save(patch: OperationPatch, undo: () => void) {
    setMessage(null)
    startTransition(async () => {
      const r = await updateOperationAction(patch).catch(() => ({ ok: false, message: '저장 응답을 확인하지 못했습니다.' }))
      if (!r.ok) undo()
      setMessage({ ok: r.ok, text: r.message })
      if (r.ok) router.refresh()
    })
  }

  function saveGap() {
    const min = Number(lo)
    const max = Number(hi)
    if (min === gapMin && max === gapMax) return
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 240 || min > max) {
      setMessage({ ok: false, text: '간격은 1~240분, 최소가 최대보다 크지 않게 넣어 주세요.' })
      setLo(String(gapMin))
      setHi(String(gapMax))
      return
    }
    save({ variation_gap_min: min, variation_gap_max: max }, () => { setLo(String(gapMin)); setHi(String(gapMax)) })
  }

  const minute = 'tnum h-7 w-12 rounded-md border border-border bg-card px-1.5 text-right font-mono text-[14px] text-foreground disabled:opacity-50'
  return (
    <div className="flex flex-col items-end gap-1">
      <div className={`flex flex-wrap items-center gap-2 rounded-full py-1 pr-1 pl-3 text-[14px] font-semibold ring-1 ${enabled ? 'bg-green-50 text-green-800 ring-green-200' : 'bg-muted text-muted-foreground ring-border'}`}>
        <Wand2 size={14} aria-hidden />
        사진 자동 변형
        <select value={nonstop ? 'continuous' : 'gap'} disabled={pending} aria-label="자동 변형 방식"
          onChange={(e) => {
            const next = e.target.value === 'continuous'
            setNonstop(next)
            save({ variation_continuous: next }, () => setNonstop(!next))
          }}
          className="h-7 rounded-md border border-border bg-card px-1.5 text-[14px] font-normal text-foreground disabled:opacity-50">
          <option value="gap">간격 두고</option>
          <option value="continuous">쉬지 않고</option>
        </select>
        {nonstop ? null : (
          <label className="flex items-center gap-1 font-normal">
            <input type="number" min={1} max={240} value={lo} disabled={pending} aria-label="최소 간격(분)"
              onChange={(e) => setLo(e.target.value)} onBlur={saveGap} className={minute} />
            ~
            <input type="number" min={1} max={240} value={hi} disabled={pending} aria-label="최대 간격(분)"
              onChange={(e) => setHi(e.target.value)} onBlur={saveGap} className={minute} />
            분
          </label>
        )}
        <Switch label="사진 자동 변형" checked={enabled} disabled={pending}
          onChange={(next) => { setEnabled(next); save({ variation_auto: next }, () => setEnabled(!next)) }} />
      </div>
      {message && !message.ok ? <span role="alert" className="text-xs text-destructive">{message.text}</span>
        : enabled && next ? <span className="text-xs text-muted-foreground">{nonstop ? '한 장씩 이어서 만드는 중' : `다음 변형 ${next}`}</span> : null}
    </div>
  )
}
