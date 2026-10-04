'use client'

import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { useFormStatus } from 'react-dom'
import { Loader2, type LucideIcon } from 'lucide-react'

type Variant = 'primary' | 'secondary' | 'destructive' | 'ghost'
type Size = 'sm' | 'md'

const VARIANT_CLASS: Record<Variant, string> = {
  primary: 'bg-accent text-on-accent hover:brightness-95 border border-transparent',
  secondary: 'bg-card text-foreground border border-border hover:bg-muted',
  destructive: 'bg-destructive text-on-destructive hover:brightness-95 border border-transparent',
  ghost: 'bg-transparent text-muted-foreground border border-transparent hover:bg-muted',
}

// 데스크톱 조밀 UI(36px) / 모바일 터치 타깃(44px)
const SIZE_CLASS: Record<Size, string> = {
  sm: 'min-h-[44px] md:min-h-[32px] px-2 text-xs',
  md: 'min-h-[44px] md:min-h-[36px] px-3.5 text-[15px]',
}

/** 버튼처럼 보여야 하는 링크용 — 새 탭을 열어야 해서 <button> 으로 감쌀 수 없는 경우 */
export const buttonClass = (variant: Variant = 'secondary', size: Size = 'md') =>
  `inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-md)] font-semibold whitespace-nowrap no-underline transition-[background-color,box-shadow,filter] duration-[180ms] ease-out ${VARIANT_CLASS[variant]} ${SIZE_CLASS[size]}`

export function Button({
  children,
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  loading = false,
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  children?: ReactNode
  variant?: Variant
  size?: Size
  icon?: LucideIcon
  loading?: boolean
}) {
  const disabled = rest.disabled || loading
  // whitespace-nowrap: 좁은 표 칸에서 '이어쓰기' 가 한 글자씩 세로로 쪼개지는 것을 막는다
  return (
    <button
      {...rest}
      disabled={disabled}
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-md)] font-semibold whitespace-nowrap transition-[background-color,box-shadow,filter] duration-[180ms] ease-out disabled:cursor-not-allowed disabled:opacity-50 ${VARIANT_CLASS[variant]} ${SIZE_CLASS[size]} ${className}`}
    >
      {loading ? (
        <Loader2 size={14} className="animate-spin" aria-hidden />
      ) : Icon ? (
        <Icon size={14} aria-hidden />
      ) : null}
      {children}
    </button>
  )
}

/** 버튼 모양의 다운로드 링크. 같은 출처 URL 이어야 download 파일명이 적용된다. */
export function DownloadButton({
  href,
  filename,
  children,
  icon: Icon,
  variant = 'secondary',
  size = 'sm',
  title,
}: {
  href: string
  filename: string
  children: ReactNode
  icon?: LucideIcon
  variant?: Variant
  size?: Size
  title?: string
}) {
  return (
    <a
      href={href}
      download={filename}
      title={title}
      className={buttonClass(variant, size)}
    >
      {Icon ? <Icon size={14} aria-hidden /> : null}
      {children}
    </a>
  )
}

/** Server Action form 안에서 pending 상태를 자동으로 잡아주는 제출 버튼 */
export function SubmitButton({
  children,
  variant = 'primary',
  size = 'md',
  icon,
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  children?: ReactNode
  variant?: Variant
  size?: Size
  icon?: LucideIcon
  className?: string
}) {
  const { pending } = useFormStatus()
  return (
    <Button
      type="submit"
      variant={variant}
      size={size}
      icon={icon}
      loading={pending}
      className={className}
      {...rest}
    >
      {children}
    </Button>
  )
}

/** 아이콘 전용 버튼 — aria-label 필수 */
export function IconButton({
  icon: Icon,
  label,
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: LucideIcon; label: string }) {
  return (
    <button
      {...rest}
      aria-label={label}
      title={label}
      className={`inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-[var(--radius-md)] border border-transparent text-muted-foreground transition-colors duration-[180ms] hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 md:h-8 md:w-8 ${className}`}
    >
      <Icon size={16} aria-hidden />
    </button>
  )
}
