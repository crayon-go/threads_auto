import type { ReactNode } from 'react'
import Link from 'next/link'
import {
  Ban,
  CheckCheck,
  CheckCircle2,
  Clock,
  FileText,
  Loader,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import { STATUS_META, type PostStatus } from '@/lib/status'

/* ── LinkButton ───────────────────────────────────────────────
   버튼처럼 보이는 링크. Server Component 에서 쓸 수 있고
   <a><button> 중첩(잘못된 마크업)도 피한다. */

export function LinkButton({
  href,
  children,
  icon: Icon,
  variant = 'secondary',
}: {
  href: string
  children: ReactNode
  icon?: LucideIcon
  variant?: 'primary' | 'secondary'
}) {
  const variantClass =
    variant === 'primary'
      ? 'bg-accent text-on-accent border-transparent hover:brightness-95'
      : 'bg-card text-foreground border-border hover:bg-muted'
  return (
    <Link
      href={href}
      className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-md)] border px-3.5 text-[15px] font-semibold transition-[background-color,filter] duration-[180ms] md:min-h-[36px] ${variantClass}`}
    >
      {Icon ? <Icon size={14} aria-hidden /> : null}
      {children}
    </Link>
  )
}

/* ── Card ─────────────────────────────────────────────────── */

export function Card({
  children,
  className = '',
  as: Tag = 'div',
}: {
  children: ReactNode
  className?: string
  as?: 'div' | 'section' | 'article'
}) {
  return (
    <Tag
      className={`rounded-[var(--radius-lg)] border border-border bg-card p-3 shadow-[var(--shadow-sm)] ${className}`}
    >
      {children}
    </Tag>
  )
}

export function CardTitle({
  children,
  icon: Icon,
  action,
  size = 'md',
}: {
  children: ReactNode
  icon?: LucideIcon
  action?: ReactNode
  /** lg — 굵은 제목과 색 아이콘 칸 (스케줄링 관리 진행 현황과 같은 모양) */
  size?: 'md' | 'lg'
}) {
  if (size === 'lg') return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-[17px] font-bold">
        {Icon ? <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon size={16} aria-hidden /></span> : null}
        {children}
      </h2>
      {action}
    </div>
  )
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold text-muted-foreground">
        {Icon ? <Icon size={14} aria-hidden /> : null}
        {children}
      </h2>
      {action}
    </div>
  )
}

/* ── Stat ─────────────────────────────────────────────────── */

export function Stat({
  label,
  value,
  sub,
  tone = 'default',
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  tone?: 'default' | 'accent' | 'warn' | 'danger'
}) {
  const toneColor =
    tone === 'accent'
      ? 'var(--c-accent)'
      : tone === 'warn'
        ? 'var(--status-pending)'
        : tone === 'danger'
          ? 'var(--c-destructive)'
          : 'var(--c-foreground)'
  return (
    <Card>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className="tnum mt-1 font-mono text-2xl leading-tight font-semibold"
        style={{ color: toneColor }}
      >
        {value}
      </p>
      {sub ? <p className="mt-1 text-xs text-muted-foreground">{sub}</p> : null}
    </Card>
  )
}

/* ── StatusBadge ──────────────────────────────────────────── */

const STATUS_ICONS: Record<PostStatus, LucideIcon> = {
  draft: FileText,
  pending: Clock,
  approved: CheckCheck,
  publishing: Loader,
  published: CheckCircle2,
  failed: XCircle,
  rejected: Ban,
}

export function StatusBadge({ status }: { status: PostStatus }) {
  const meta = STATUS_META[status]
  if (!meta) return null
  const Icon = STATUS_ICONS[status]
  const color = `var(${meta.cssVar})`
  return (
    <span
      className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border px-2 text-xs font-medium"
      style={{
        color,
        borderColor: `color-mix(in srgb, ${color} 32%, transparent)`,
        background: `color-mix(in srgb, ${color} 12%, transparent)`,
      }}
    >
      <Icon size={12} aria-hidden className={meta.pulse ? 'animate-spin' : undefined} />
      {meta.label}
    </span>
  )
}

/* ── Badge (범용) ─────────────────────────────────────────── */

export function Badge({
  children,
  tone = 'neutral',
  icon: Icon,
}: {
  children: ReactNode
  tone?: 'neutral' | 'info' | 'warn' | 'danger' | 'success'
  icon?: LucideIcon
}) {
  const color = {
    neutral: 'var(--c-muted-foreground)',
    info: 'var(--c-primary)',
    warn: 'var(--status-pending)',
    danger: 'var(--c-destructive)',
    success: 'var(--status-published)',
  }[tone]
  return (
    <span
      className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border px-2 text-xs font-medium"
      style={{
        color,
        borderColor: `color-mix(in srgb, ${color} 32%, transparent)`,
        background: `color-mix(in srgb, ${color} 12%, transparent)`,
      }}
    >
      {Icon ? <Icon size={12} aria-hidden /> : null}
      {children}
    </span>
  )
}

/* ── EmptyState ───────────────────────────────────────────── */

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon?: LucideIcon
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
      {Icon ? <Icon size={28} className="text-muted-foreground" aria-hidden /> : null}
      <p className="font-medium">{title}</p>
      {description ? (
        <p className="max-w-md text-xs text-muted-foreground">{description}</p>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  )
}

/* ── Table ────────────────────────────────────────────────── */

export function Table({ children }: { children: ReactNode }) {
  return (
    <div className="w-full overflow-x-auto">
      <table className="w-full border-separate border-spacing-0 text-[15px]">{children}</table>
    </div>
  )
}

export function Th({
  children,
  align = 'left',
  className = '',
}: {
  children: ReactNode
  align?: 'left' | 'right' | 'center'
  /** 좁은 화면에서 열을 숨길 때 'hidden md:table-cell' 처럼 쓴다 */
  className?: string
}) {
  return (
    <th
      className={`sticky top-0 z-[1] h-8 border-b border-border bg-muted px-2 text-xs font-semibold text-muted-foreground ${className}`}
      style={{ textAlign: align }}
      scope="col"
    >
      {children}
    </th>
  )
}

export function Td({
  children,
  align = 'left',
  className = '',
}: {
  children: ReactNode
  align?: 'left' | 'right' | 'center'
  className?: string
}) {
  return (
    <td
      className={`border-b border-border px-2 ${className}`}
      style={{ textAlign: align, height: 'var(--table-row-height)' }}
    >
      {children}
    </td>
  )
}

/* ── Alert ────────────────────────────────────────────────── */

export function Alert({
  tone = 'info',
  icon: Icon,
  title,
  children,
}: {
  tone?: 'info' | 'warn' | 'danger' | 'success'
  icon?: LucideIcon
  title?: string
  children?: ReactNode
}) {
  const color = {
    info: 'var(--c-primary)',
    warn: 'var(--status-pending)',
    danger: 'var(--c-destructive)',
    success: 'var(--status-published)',
  }[tone]
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className="flex items-start gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-[15px]"
      style={{
        borderColor: `color-mix(in srgb, ${color} 35%, transparent)`,
        background: `color-mix(in srgb, ${color} 8%, transparent)`,
      }}
    >
      {Icon ? (
        <Icon size={15} aria-hidden className="mt-[2px] shrink-0" style={{ color }} />
      ) : null}
      <div className="min-w-0">
        {title ? (
          <p className="font-semibold" style={{ color }}>
            {title}
          </p>
        ) : null}
        {children ? <div className="text-foreground/90">{children}</div> : null}
      </div>
    </div>
  )
}

/* ── PageHeader ───────────────────────────────────────────── */

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
      <div>
        <h1 className="text-lg font-semibold">{title}</h1>
        {description ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {action}
    </div>
  )
}
