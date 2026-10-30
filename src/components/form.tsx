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

/**
 * 몇 개 안 되는 선택지를 한눈에 보이게 펼친 라디오 묶음. 셀렉트를 열어 봐야 알 수 있는 것보다
 * 지금 무엇이 골라졌는지 바로 보인다. count 를 주면 옆에 재고를 붙이고, disabled 면 고를 수 없다.
 */
export function ChoiceGroup<T extends string>({
  name,
  label,
  value,
  options,
  onChange,
  disabled,
  hideLabel,
}: {
  name: string
  label: string
  /** 옆에 이미 제목이 있을 때 — 화면에서만 숨기고 읽기 프로그램에는 남긴다 */
  hideLabel?: boolean
  value: T
  options: readonly { value: T; label: string; count?: number; disabled?: boolean }[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-1" disabled={disabled}>
      <legend className={hideLabel ? 'sr-only' : 'mb-1 text-xs font-medium text-foreground'}>{label}</legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => {
          const checked = o.value === value
          return (
            <label
              key={o.value}
              className={`inline-flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-[var(--radius-md)] border px-3 text-[15px] transition-colors duration-[180ms] has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring md:min-h-[36px] ${
                checked ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-border bg-card text-foreground hover:bg-muted'
              }`}
            >
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={checked}
                disabled={o.disabled}
                onChange={() => onChange(o.value)}
                className="sr-only"
              />
              {o.label}
              {o.count !== undefined ? <span className="tnum text-xs font-normal text-muted-foreground">{o.count}</span> : null}
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

/** 켜고 끄는 스위치. 누르는 즉시 반영되는 설정에 쓴다 (폼 제출용 체크박스는 Checkbox). */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  /** 화면에 보이지 않는 이름 — 옆에 보이는 제목과 같게 준다 */
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-[180ms] focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-primary' : 'bg-border'
      }`}
    >
      <span
        aria-hidden
        className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform duration-[180ms] ${checked ? 'translate-x-6' : 'translate-x-1'}`}
      />
    </button>
  )
}
