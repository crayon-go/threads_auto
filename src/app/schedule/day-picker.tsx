'use client'

/**
 * 스케줄링 관리에서 볼 날을 고른다 — ‹ 하루 전 · 날짜(달력) · 하루 뒤 › · 오늘 (2026-11-13 사용자).
 * 주소의 ?date= 로 옮겨 새로고침해도 그날을 본다. 계획은 그날 0시에 세워 미래는 볼 것이 없어 오늘까지만.
 */
import { useRef } from 'react'
import { useRouter } from 'next/navigation'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'

const shift = (dayKey: string, days: number) => {
  const [y, m, d] = dayKey.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

export function DayPicker({ dayKey, today, label }: { dayKey: string; today: string; label: string }) {
  const router = useRouter()
  const input = useRef<HTMLInputElement>(null)
  const go = (key: string) => router.push(key >= today ? '/schedule' : `/schedule?date=${key}`)
  const isToday = dayKey >= today
  const arrow = 'flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] border border-border bg-card text-foreground transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40'

  return (
    <div className="flex items-center gap-1.5">
      <button type="button" className={arrow} aria-label="하루 전" onClick={() => go(shift(dayKey, -1))}>
        <ChevronLeft size={18} aria-hidden />
      </button>
      <span className="relative">
        <button type="button" onClick={() => input.current?.showPicker?.()}
          className={`flex h-9 min-w-[150px] items-center justify-center gap-2 rounded-[var(--radius-md)] border px-3 text-[15px] font-bold transition ${isToday ? 'border-border bg-card hover:bg-muted' : 'border-primary bg-primary/10 text-primary hover:bg-primary/15'}`}>
          <CalendarDays size={16} aria-hidden />{label}
        </button>
        {/* 달력은 브라우저 기본 달력을 연다 — 보이지 않게 버튼 밑에 둔다 */}
        <input ref={input} type="date" value={dayKey} max={today} aria-label="날짜 고르기" tabIndex={-1}
          onChange={(e) => { if (e.target.value) go(e.target.value) }}
          className="pointer-events-none absolute inset-0 opacity-0" />
      </span>
      <button type="button" className={arrow} aria-label="하루 뒤" disabled={isToday} onClick={() => go(shift(dayKey, 1))}>
        <ChevronRight size={18} aria-hidden />
      </button>
      <button type="button" disabled={isToday} onClick={() => go(today)}
        className="h-9 rounded-[var(--radius-md)] border border-border bg-card px-3 text-[15px] font-semibold transition hover:bg-muted disabled:cursor-default disabled:opacity-40">
        오늘
      </button>
    </div>
  )
}
