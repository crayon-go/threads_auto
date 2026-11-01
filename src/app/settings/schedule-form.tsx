'use client'

import { startTransition, useActionState, useState, type ReactNode } from 'react'
import { CalendarClock, CheckCircle2, ChevronRight, Clock, Hand, Image as ImageIcon, Inbox, MessageSquare, PenLine, Save, Send, ShieldCheck, type LucideIcon } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Checkbox, Field, Input, Select, Textarea } from '@/components/form'
import { SubmitButton } from '@/components/button'
import { saveSchedule, type ActionResult } from './actions'
import type { PublicSettings } from '@/lib/settings'

const HOURS = Array.from({ length: 25 }, (_, i) => i)

// props 는 RSC 페이로드로 HTML 에 직렬화된다 → 시크릿이 빠진 PublicSettings 만 받는다
export function ScheduleForm({ settings: initialSettings, version: initialVersion }: { settings: PublicSettings; version: string }) {
  // Keep refreshed RSC props from pairing older inputs with a newer edit version.
  const [settings] = useState(initialSettings)
  const [version, setVersion] = useState(initialVersion)
  const [state, action, saving] = useActionState<ActionResult | null, FormData>(async (prev, data) => {
    try {
      const result = await saveSchedule(prev, data)
      if (result.ok && result.version) setVersion(result.version)
      return result
    }
    catch { return { ok: false, message: '저장 응답을 확인하지 못했습니다. 입력은 유지했습니다. 저장 상태를 확인하세요.' } }
  }, null)

  // 서버에서도 같은 규칙을 검증하지만, 저장 전에 미리 보여 준다
  const [min, setMin] = useState(settings.posts_per_day_min)
  const [interval, setCheckInterval] = useState(settings.reply_check_interval_min)
  const [autoDraft, setAutoDraft] = useState(settings.reply_auto_draft)
  const [autoPublish, setAutoPublish] = useState(settings.reply_auto_publish)
  const [start, setStart] = useState(settings.active_hours_start)
  const [end, setEnd] = useState(settings.active_hours_end)
  const [gap, setGap] = useState(settings.min_gap_minutes)
  const [max, setMax] = useState(settings.posts_per_day_max)

  const windowMinutes = Math.max(0, (end - start) * 60 - 1)
  const feasibleMax = gap > 0 ? Math.floor(windowMinutes / gap) + 1 : max
  const infeasible = end > start && max > feasibleMax

  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`

  return (
      <form onSubmit={(event) => {
        event.preventDefault()
        // Dispatch manually so React does not reset uncontrolled inputs after a rejected save.
        const data = new FormData(event.currentTarget)
        for (const key of ['auto_publish', 'image_variation_enabled', 'media_screen_enabled', 'reply_auto_draft', 'reply_auto_publish']) {
          data.set(key, data.has(key) ? 'on' : 'off')
        }
        if (autoPublish && !settings.reply_auto_publish &&
            !window.confirm('답글 자동 게시를 켜면 자동으로 만든 답글이 승인 없이 올라갑니다. 저장할까요?')) return
        startTransition(() => action(data))
      }}>
        <input type="hidden" name="version" value={version} />
        <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3">
        <Card as="section">
        <CardTitle icon={CalendarClock}>게시 스케줄</CardTitle>
        <div className="flex flex-col gap-3">
        <p className="rounded-[var(--radius-md)] bg-muted px-3 py-2 text-[15px]">
          하루 <b className="tnum">{min}~{max}개</b> · <b className="tnum">{hh(start)}–{hh(end)}</b> 사이 · 글 간격 최소{' '}
          <b className="tnum">{gap}분</b>
        </p>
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
                <Field label="질문글 비율 (%)" htmlFor="question_post_ratio">
                  <Input
                    id="question_post_ratio"
                    name="question_post_ratio"
                    type="number"
                    min={0}
                    max={100}
                    defaultValue={Math.round(settings.question_post_ratio * 100)}
                  />
                </Field>
                <Field label="사진·영상 첨부 비율 (%)" htmlFor="media_post_ratio">
                  <Input
                    id="media_post_ratio"
                    name="media_post_ratio"
                    type="number"
                    min={0}
                    max={100}
                    defaultValue={Math.round(settings.media_post_ratio * 100)}
                  />
                </Field>
              </div>
            </Section>

            <Section icon={ShieldCheck} title="승인">
              <Checkbox
                name="auto_publish"
                label="자동 게시 모드"
                description="스케줄러가 만든 글을 승인 없이 게시합니다. 직접 만든 글은 항상 승인을 거칩니다."
                defaultChecked={settings.auto_publish}
              />
            </Section>
          </div>
        </div>

        <Section icon={ImageIcon} title="사진">
          <div className="grid gap-3 lg:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Checkbox
                name="image_variation_enabled"
                label="사진 변형"
                description="변형본만 게시합니다. 원본은 올리지 않습니다."
                defaultChecked={settings.image_variation_enabled}
              />
              <Field label="변형 프롬프트" htmlFor="image_variation_prompt">
                <Textarea
                  id="image_variation_prompt"
                  name="image_variation_prompt"
                  rows={4}
                  defaultValue={settings.image_variation_prompt}
                  maxLength={4000}
                />
              </Field>
            </div>
            <div className="flex flex-col gap-2">
              <Checkbox
                name="media_screen_enabled"
                label="게시 전 사진 검사"
                description="다른 항공사 승무복, 본인 아닌 이름이 보이는 사진을 거릅니다."
                defaultChecked={settings.media_screen_enabled}
              />
              <Field label="추가 차단 규칙" htmlFor="media_screen_extra_rules" hint="한 줄에 하나씩">
                <Textarea
                  id="media_screen_extra_rules"
                  name="media_screen_extra_rules"
                  rows={4}
                  defaultValue={settings.media_screen_extra_rules}
                  maxLength={2000}
                />
              </Field>
            </div>
          </div>
        </Section>

        </div>
        </Card>

        <Card as="section">
          <CardTitle icon={MessageSquare}>댓글 자동화</CardTitle>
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
                <Field label="댓글 확인 주기 (분)" htmlFor="reply_check_interval_min">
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
                  description="수집할 때마다 새 댓글에 초안을 만듭니다. 스팸·주의·대댓글은 빼고 만듭니다."
                  checked={autoDraft}
                  onCheckedChange={setAutoDraft}
                />
                <Field label="한 번에 최대 (개)" htmlFor="reply_auto_draft_max">
                  <Input
                    id="reply_auto_draft_max"
                    name="reply_auto_draft_max"
                    type="number"
                    min={1}
                    max={10}
                    defaultValue={settings.reply_auto_draft_max}
                    className="max-w-[160px]"
                  />
                </Field>
              </Section>

              <Section icon={Send} title="게시">
                <Checkbox
                  name="reply_auto_publish"
                  label="답글 자동 게시"
                  description={autoDraft
                    ? '자동으로 만든 초안을 승인 없이 올립니다. 검토 경고가 붙은 초안은 승인 큐로 갑니다.'
                    : '초안 자동 생성을 켜야 동작합니다.'}
                  checked={autoPublish}
                  onCheckedChange={setAutoPublish}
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

        {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}

        <div>
          <SubmitButton icon={Save} disabled={saving}>{saving ? '저장 중...' : '설정 저장'}</SubmitButton>
        </div>
        </fieldset>
      </form>
  )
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
