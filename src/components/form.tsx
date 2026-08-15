import type {
  ComponentPropsWithRef,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
} from 'react'

/** 라벨은 항상 보이게 한다 (placeholder를 라벨로 쓰지 않는다) */
export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
  className = '',
}: {
  label: string
  htmlFor?: string
  hint?: string
  error?: string
  children: ReactNode
  className?: string
}) {
  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <label htmlFor={htmlFor} className="text-xs font-medium text-foreground">
        {label}
      </label>
      {children}
      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  )
}

const CONTROL_CLASS =
  'w-full rounded-[var(--radius-md)] border border-border bg-card px-2.5 py-2 text-[15px] text-foreground transition-[border-color,box-shadow] duration-[180ms] placeholder:text-muted-foreground/70 focus-visible:border-ring disabled:opacity-60'

export function Input({ className = '', ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={`${CONTROL_CLASS} min-h-[40px] md:min-h-[36px] ${className}`} />
}

// ref 를 받는다 — 내용에 맞춰 높이를 늘리려면 부르는 쪽이 DOM 노드를 잡아야 한다.
// React 19 는 함수 컴포넌트가 ref 를 그냥 prop 으로 받으므로 forwardRef 가 필요 없다.
export function Textarea({ className = '', ...rest }: ComponentPropsWithRef<'textarea'>) {
  return <textarea {...rest} className={`${CONTROL_CLASS} resize-y leading-relaxed ${className}`} />
}

export function Select({
  className = '',
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...rest}
      className={`${CONTROL_CLASS} min-h-[40px] cursor-pointer md:min-h-[36px] ${className}`}
    >
      {children}
    </select>
  )
}

/**
 * 체크박스 + 설명. 라벨 전체가 클릭 대상이고 터치 타깃 44px를 확보한다.
 * onCheckedChange 를 주면 제어 컴포넌트로 동작한다 (체크 상태에 따라 UI를 바꿔야 할 때).
 */
export function Checkbox({
  name,
  label,
  description,
  defaultChecked,
  checked,
  onCheckedChange,
  id,
}: {
  name: string
  label: string
  description?: string
  defaultChecked?: boolean
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
  id?: string
}) {
  const inputId = id ?? name
  const controlled = checked !== undefined
  return (
    <label
      htmlFor={inputId}
      className="flex min-h-[44px] cursor-pointer items-start gap-2 py-1 md:min-h-0"
    >
      <input
        id={inputId}
        name={name}
        type="checkbox"
        {...(controlled
          ? { checked, onChange: (e) => onCheckedChange?.(e.target.checked) }
          : { defaultChecked, onChange: (e) => onCheckedChange?.(e.target.checked) })}
        className="mt-[3px] h-4 w-4 cursor-pointer accent-[var(--c-primary)]"
      />
      <span className="min-w-0">
        <span className="block text-[15px] font-medium">{label}</span>
        {description ? (
          <span className="block text-xs text-muted-foreground">{description}</span>
        ) : null}
      </span>
    </label>
  )
}
