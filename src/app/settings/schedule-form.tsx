'use client'

import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { AlertTriangle, CalendarClock, CheckCircle2, ChevronRight, Clock, Hand, Image as ImageIcon, Inbox, Loader2, MessageSquare, PenLine, Send, ShieldCheck, type LucideIcon } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Checkbox, Field, Input, Select, Textarea } from '@/components/form'
import { saveSchedule, type ActionResult } from './actions'

/** 입력이 멈춘 뒤 이만큼 지나면 저장한다. 긴 글(프롬프트)은 조금 더 기다린다. */
const SAVE_DELAY_MS = 700
const TEXT_SAVE_DELAY_MS = 1200
const CHECKBOXES = ['auto_publish', 'reply_auto_draft', 'reply_auto_publish'] as const
import type { PublicSettings } from '@/lib/settings'

const HOURS = Array.from({ length: 25 }, (_, i) => i)

// props 는 RSC 페이로드로 HTML 에 직렬화된다 → 시크릿이 빠진 PublicSettings 만 받는다
export function ScheduleForm({ settings: initialSettings, version: initialVersion }: { settings: PublicSettings; version: string }) {
  // Keep refreshed RSC props from pairing older inputs with a newer edit version.
  const [settings] = useState(initialSettings)
  const [version, setVersion] = useState(initialVersion)
  // 저장은 차례로 돈다. 앞 저장이 끝나기 전에 모은 입력도 실행 시점의 최신 버전으로 보낸다
  const versionRef = useRef(initialVersion)
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    data.set('version', versionRef.current)
    try {
      const result = await saveSchedule(prev, data)
      if (result.ok && result.version) {
        versionRef.current = result.version
        setVersion(result.version)
      }
      return result
    }
    catch { return { ok: false, message: '저장 응답을 확인하지 못했습니다. 입력은 유지했습니다. 저장 상태를 확인하세요.' } }
  }, null)

  // 입력하면 알아서 저장한다 — 저장 버튼이 없다 (2026-11-02 사용자 요청)
  const formRef = useRef<HTMLFormElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [invalid, setInvalid] = useState(false)
  const saveNow = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const form = formRef.current
    if (!form) return
    // 범위를 벗어났거나 비운 칸이 있으면 저장하지 않고 알린다 (고치면 다시 저장한다)
    if (!form.checkValidity()) return setInvalid(true)
    setInvalid(false)
    const data = new FormData(form)
    for (const key of CHECKBOXES) data.set(key, data.has(key) ? 'on' : 'off')
    startTransition(() => action(data))
  }
  const saveSoon = (event: FormEvent<HTMLFormElement>) => {
    if (timer.current) clearTimeout(timer.current)
    const delay = event.target instanceof HTMLTextAreaElement ? TEXT_SAVE_DELAY_MS : SAVE_DELAY_MS
    timer.current = setTimeout(saveNow, delay)
  }
  // 저장 전에 다른 메뉴로 가도 입력을 잃지 않게 남은 저장을 바로 보낸다
  const flush = useRef(saveNow)
  flush.current = saveNow
  useEffect(() => () => { if (timer.current) flush.current() }, [])

  // 서버에서도 같은 규칙을 검증하지만, 저장 전에 미리 보여 준다
  const [min, setMin] = useState(settings.posts_per_day_min)
  const [interval, setCheckInterval] = useState(settings.reply_check_interval_min)
  const [autoDraft, setAutoDraft] = useState(settings.reply_auto_draft)
  const [autoPublish, setAutoPublish] = useState(settings.reply_auto_publish)
  const [postAutoPublish, setPostAutoPublish] = useState(settings.auto_publish)
  const [start, setStart] = useState(settings.active_hours_start)
  const [end, setEnd] = useState(settings.active_hours_end)
  const [gap, setGap] = useState(settings.min_gap_minutes)
  const [max, setMax] = useState(settings.posts_per_day_max)

  const windowMinutes = Math.max(0, (end - start) * 60 - 1)
  const feasibleMax = gap > 0 ? Math.floor(windowMinutes / gap) + 1 : max
  const infeasible = end > start && max > feasibleMax

  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`

  return (
      <form
        ref={formRef}
        onChange={saveSoon}
        onSubmit={(event) => {
          // 엔터는 기다리지 않고 바로 저장한다.
          // Dispatch manually so React does not reset uncontrolled inputs after a rejected save.
          event.preventDefault()
          saveNow()
        }}
      >
        <input type="hidden" name="version" value={version} />
        {/* 저장 중에도 입력을 막지 않는다 — 막으면 타이핑하던 칸의 포커스가 빠진다 */}
        <fieldset className="flex min-w-0 flex-col gap-3">
        <Card as="section">
        <CardTitle size="lg" icon={CalendarClock} action={<SaveStatus saving={saving} invalid={invalid} result={state} />}>게시 스케줄</CardTitle>
        <div className="flex flex-col gap-3">
        <div className="grid gap-3 lg:grid-cols-2">
          <Section icon={Clock} title="게시 시간과 개수">
            <div className="grid grid-cols-2 gap-3">
              <Field label="하루 최소 글 수" htmlFor="posts_per_day_min" hint="0이면 쉬는 날이 생깁니다">
                <Input
                  id="posts_per_day_min"
                  name="posts_per_day_min"
                  type="number"
                  min={0}
                  max={10}
                  value={min}
                  onChange={(e) => setMin(Number(e.target.value))}
                />
              </Field>
              <Field label="하루 최대 글 수" htmlFor="posts_per_day_max" hint="직접 올린 글 포함">
                <Input
                  id="posts_per_day_max"
                  name="posts_per_day_max"
                  type="number"
                  min={0}
                  max={10}
                  value={max}
                  onChange={(e) => setMax(Number(e.target.value))}
                />
              </Field>
              <Field label="시작 시각" htmlFor="active_hours_start">
                <Select
                  id="active_hours_start"
                  name="active_hours_start"
                  value={start}
                  onChange={(e) => setStart(Number(e.target.value))}
                >
                  {HOURS.slice(0, 24).map((h) => (
                    <option key={h} value={h}>{hh(h)}</option>
                  ))}
                </Select>
              </Field>
              <Field label="종료 시각" htmlFor="active_hours_end">
                <Select
                  id="active_hours_end"
                  name="active_hours_end"
                  value={end}
                  onChange={(e) => setEnd(Number(e.target.value))}
                >
                  {HOURS.slice(1).map((h) => (
                    <option key={h} value={h}>{hh(h)}</option>
                  ))}
                </Select>
              </Field>
            </div>
            <HourBar start={start} end={end} />
            <Field label="글 사이 최소 간격 (분)" htmlFor="min_gap_minutes">
              <Input
                id="min_gap_minutes"
                name="min_gap_minutes"
                type="number"
                min={0}
                max={720}
                value={gap}
                onChange={(e) => setGap(Number(e.target.value))}
                className="max-w-[160px]"
              />
            </Field>
            {infeasible ? (
              <Alert tone="warn" title="이 조합으로는 다 올릴 수 없습니다">
                {end - start}시간에 {gap}분 간격이면 최대 {feasibleMax}개입니다. 개수를 줄이거나 간격·시간대를 바꾸세요.
              </Alert>
            ) : null}
          </Section>

          <div className="flex flex-col gap-3">
            <Section icon={PenLine} title="글 구성">
              <div className="grid grid-cols-2 gap-3">
                {/* 사진·질문·승무원은 쿠팡글처럼 'N일에 M개' (2026-11-28 사용자 — 글마다 확률이면 며칠씩 안 나왔다) */}
                <NDays label="사진·영상 글" name="media" hint="일반글 중. 계획 때 자리를 정하고, 쓸 사진이 없으면 글만"
                  every={settings.media_every_days} count={settings.media_count} />
                <NDays label="질문글" name="question" every={settings.question_every_days} count={settings.question_count} />
                <NDays label="승무원 소재 글" name="crew" hint="일반글 중 승무원 시절 이야기. 반응이 가장 좋은 소재입니다"
                  every={settings.crew_every_days} count={settings.crew_count} />
                <Field label="스하리 프로젝트 글" htmlFor="shari_every_days" hint="팔로워 1000명 단위 목표로 '스하리 1000명 프로젝트' 태그를 달아 점심 전후·저녁에 올립니다">
                  <Select id="shari_every_days" name="shari_every_days" defaultValue={String(settings.shari_every_days)}>
                    <option value="0">끔</option>
                    <option value="1">매일</option>
                    <option value="2">2일에 1번</option>
                    <option value="3">3일에 1번</option>
                  </Select>
                </Field>
                <Field label="기내 TMI 시리즈" htmlFor="cabin_every_days" hint="손님은 잘 모르는 기내 디테일 하나를 글만으로 올립니다. 소재가 떨어지면 쉽니다">
                  <Select id="cabin_every_days" name="cabin_every_days" defaultValue={String(settings.cabin_every_days)}>
                    <option value="0">끔</option>
                    <option value="1">매일</option>
                    <option value="2">2일에 1번</option>
                    <option value="3">3일에 1번</option>
                  </Select>
                </Field>
                <Field label="쿠팡글" htmlFor="coupang_every_days" hint="하루 글 수 안에서 날짜에 고르게 나눕니다. 시간대는 위 쿠팡 카드에">
                  <div className="flex gap-2">
                    <Select id="coupang_every_days" name="coupang_every_days" defaultValue={String(settings.coupang_every_days)}>
                      <option value="0">끔</option>
                      {[1, 2, 3, 4, 5, 6, 7].map((n) => <option key={n} value={n}>{n}일에</option>)}
                    </Select>
                    <Select id="coupang_count" name="coupang_count" aria-label="쿠팡글 개수" defaultValue={String(settings.coupang_count)}>
                      {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}개</option>)}
                    </Select>
                  </div>
                </Field>
              </div>
            </Section>

            <Section icon={ShieldCheck} title="승인">
              <Checkbox
                name="auto_publish"
                label="자동 게시 모드"
                description="스케줄러가 만든 글을 승인 없이 게시합니다. 직접 만든 글은 항상 승인을 거칩니다."
                checked={postAutoPublish}
                onCheckedChange={(on) => {
                  if (on && !window.confirm('자동 게시 모드를 켜면 스케줄러가 만든 글이 승인 없이 올라갑니다. 켤까요?')) return
                  setPostAutoPublish(on)
                }}
              />
            </Section>
          </div>
        </div>

        <Section icon={ImageIcon} title="사진 변형 프롬프트">
          {/* 변형·사진 검사는 항상 켠다 (2026-11-02 사용자 결정 — 끄면 사진을 쓸 수 없거나 검사 없이 나간다).
              화면에서 숨기고 저장값을 그대로 보낸다. 추가 차단 규칙도 쓰지 않아 숨긴다. */}
          <input type="hidden" name="image_variation_enabled" value={settings.image_variation_enabled ? 'on' : 'off'} />
          <input type="hidden" name="media_screen_enabled" value={settings.media_screen_enabled ? 'on' : 'off'} />
          <input type="hidden" name="media_screen_extra_rules" value={settings.media_screen_extra_rules} />
          <Textarea
            id="image_variation_prompt"
            name="image_variation_prompt"
            aria-label="사진 변형 프롬프트"
            rows={4}
            defaultValue={settings.image_variation_prompt}
            maxLength={4000}
          />
        </Section>

        </div>
        </Card>

        <Card as="section">
          <CardTitle size="lg" icon={MessageSquare} action={<SaveStatus saving={saving} invalid={invalid} result={state} />}>댓글 자동화</CardTitle>
          <div className="flex flex-col gap-3">
            <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-[var(--radius-md)] bg-muted px-3 py-2 text-[15px]">
              <Step on label={`댓글 수집 ${interval}분마다`} />
              <ChevronRight size={14} aria-hidden className="text-muted-foreground" />
              <Step on label="스팸·주의 표시" />
              <ChevronRight size={14} aria-hidden className="text-muted-foreground" />
              <Step on={autoDraft} label={autoDraft ? '답글 초안 자동 생성' : '답글 초안은 직접 요청'} />
              <ChevronRight size={14} aria-hidden className="text-muted-foreground" />
              <Step on={autoDraft && autoPublish} label={autoDraft && autoPublish ? '승인 없이 게시' : '승인 후 게시'} />
            </ol>
            <div className="grid gap-3 lg:grid-cols-3">
              <Section icon={Inbox} title="수집">
                <Field label="댓글 확인 주기 (분)" htmlFor="reply_check_interval_min" hint="이 간격마다 새 댓글을 모아 모두 초안을 만듭니다. 새 글을 올린 뒤 3시간은 15분마다 봅니다">
                  <Input
                    id="reply_check_interval_min"
                    name="reply_check_interval_min"
                    type="number"
                    min={10}
                    max={1440}
                    value={interval}
                    onChange={(e) => setCheckInterval(Number(e.target.value))}
                    className="max-w-[160px]"
                  />
                </Field>
                <Field label="댓글을 볼 기간 (일)" htmlFor="reply_lookback_days" hint="게시한 지 이 기간 안의 글">
                  <Input
                    id="reply_lookback_days"
                    name="reply_lookback_days"
                    type="number"
                    min={1}
                    max={60}
                    defaultValue={settings.reply_lookback_days}
                    className="max-w-[160px]"
                  />
                </Field>
              </Section>

              <Section icon={PenLine} title="답글 초안">
                <Checkbox
                  name="reply_auto_draft"
                  label="초안 자동 생성"
                  description="확인할 때마다 새 댓글 전부에 오래된 순서로 초안을 만듭니다. 스팸·주의·대댓글은 빼고 만듭니다."
                  checked={autoDraft}
                  onCheckedChange={setAutoDraft}
                />
              </Section>

              <Section icon={Send} title="게시">
                <Checkbox
                  name="reply_auto_publish"
                  label="답글 자동 게시"
                  description={autoDraft
                    ? '자동으로 만든 초안을 승인 없이, 오래된 댓글 순서대로 하나씩 올립니다. 앞 답글이 올라간 뒤 아래 간격에서 무작위로 쉬고 다음 답글을 올립니다. 검토 경고가 붙은 초안은 승인 큐로 갑니다.'
                    : '초안 자동 생성을 켜야 동작합니다.'}
                  checked={autoPublish}
                  onCheckedChange={(on) => {
                    if (on && !window.confirm('답글 자동 게시를 켜면 자동으로 만든 답글이 승인 없이 올라갑니다. 켤까요?')) return
                    setAutoPublish(on)
                  }}
                />
                <div className="grid grid-cols-2 gap-3">
                  <Field label="답글 간격 최소 (분)" htmlFor="reply_gap_min_minutes">
                    <Input
                      id="reply_gap_min_minutes"
                      name="reply_gap_min_minutes"
                      type="number"
                      min={1}
                      max={30}
                      defaultValue={settings.reply_gap_min_minutes}
                    />
                  </Field>
                  <Field label="최대 (분)" htmlFor="reply_gap_max_minutes">
                    <Input
                      id="reply_gap_max_minutes"
                      name="reply_gap_max_minutes"
                      type="number"
                      min={1}
                      max={30}
                      defaultValue={settings.reply_gap_max_minutes}
                    />
                  </Field>
                </div>
              </Section>
            </div>
          </div>
        </Card>

        {/* 성공은 제목 옆 '저장됨' 으로 충분하다. 실패만 이유를 크게 보인다 */}
        {state && !state.ok && !saving ? <Alert tone="danger">{state.message}</Alert> : null}
        {invalid ? <Alert tone="warn">비어 있거나 허용 범위를 벗어난 칸이 있어 저장하지 않았습니다. 고치면 바로 저장합니다.</Alert> : null}
        </fieldset>
      </form>
  )
}

/** 자동 저장 상태. 버튼 대신 제목 옆에 작게 보인다. */
function SaveStatus({ saving, invalid, result }: { saving: boolean; invalid: boolean; result: ActionResult | null }) {
  if (saving) return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Loader2 size={13} className="animate-spin" aria-hidden />저장 중</span>
  if (invalid || (result && !result.ok)) return <span className="inline-flex items-center gap-1 text-xs text-destructive"><AlertTriangle size={13} aria-hidden />저장 안 됨</span>
  if (result?.ok) return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><CheckCircle2 size={13} aria-hidden className="text-primary" />저장됨</span>
  return <span className="text-xs text-muted-foreground">입력하면 자동 저장</span>
}

/** 댓글 자동화 흐름의 한 단계. 꺼진 단계는 흐리게 보인다. */
function Step({ on, label }: { on: boolean; label: string }) {
  return (
    <li className={`inline-flex items-center gap-1 ${on ? 'font-semibold' : 'text-muted-foreground'}`}>
      {on ? <CheckCircle2 size={14} aria-hidden className="text-primary" /> : <Hand size={14} aria-hidden />}
      {label}
    </li>
  )
}

function Section({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded-[var(--radius-md)] border border-border p-3">
      <h3 className="flex items-center gap-1.5 text-[15px] font-semibold">
        <Icon size={15} aria-hidden className="text-primary" />
        {title}
      </h3>
      {children}
    </section>
  )
}

/** 하루 24시간 중 게시하는 시간대를 막대로 보여 준다. */
function HourBar({ start, end }: { start: number; end: number }) {
  const valid = end > start
  return (
    <div aria-hidden>
      <div className="relative h-2.5 overflow-hidden rounded-full bg-muted">
        {valid ? (
          <div
            className="absolute inset-y-0 rounded-full bg-primary"
            style={{ left: `${(start / 24) * 100}%`, width: `${((end - start) / 24) * 100}%` }}
          />
        ) : null}
      </div>
      <div className="tnum mt-1 flex justify-between text-xs text-muted-foreground">
        <span>0시</span><span>6시</span><span>12시</span><span>18시</span><span>24시</span>
      </div>
    </div>
  )
}

/** 'N일에 M개' 입력 — 일수 0 이면 끈다 (쿠팡글과 같은 모양) */
function NDays({ label, name, hint, every, count }: { label: string; name: 'media' | 'question' | 'crew'; hint?: string; every: number; count: number }) {
  return (
    <Field label={label} htmlFor={`${name}_every_days`} hint={hint}>
      <div className="flex gap-2">
        <Select id={`${name}_every_days`} name={`${name}_every_days`} defaultValue={String(every)}>
          <option value="0">끔</option>
          {[1, 2, 3, 4, 5, 6, 7].map((n) => <option key={n} value={n}>{n}일에</option>)}
        </Select>
        <Select id={`${name}_count`} name={`${name}_count`} aria-label={`${label} 개수`} defaultValue={String(count)}>
          {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}개</option>)}
        </Select>
      </div>
    </Field>
  )
}
