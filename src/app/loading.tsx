export default function Loading() {
  return (
    <div role="status" aria-live="polite" className="rounded-[var(--radius-lg)] border border-border bg-card p-4">
      <p className="text-sm text-muted-foreground">화면을 불러오는 중입니다…</p>
    </div>
  )
}
