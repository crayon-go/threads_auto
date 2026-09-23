'use client'

import { startTransition, useActionState, useState } from 'react'
import { CalendarClock, Save, ScanEye, Wand2 } from 'lucide-react'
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
  const [start, setStart] = useState(settings.active_hours_start)
  const [end, setEnd] = useState(settings.active_hours_end)
  const [gap, setGap] = useState(settings.min_gap_minutes)
  const [max, setMax] = useState(settings.posts_per_day_max)

  const windowMinutes = Math.max(0, (end - start) * 60 - 1)
  const feasibleMax = gap > 0 ? Math.floor(windowMinutes / gap) + 1 : max
  const infeasible = end > start && max > feasibleMax

  return (
    <Card as="section">
      <CardTitle icon={CalendarClock}>게시 스케줄</CardTitle>
      <p className="mb-3 text-xs text-muted-foreground">
        시간 제한은 글·답글·이어쓰기에 모두 적용합니다. 하루 최대 개수와 최소 간격은 대시보드의 본글 게시 이력 기준이며,
        수동 게시에도 적용합니다. 종료 시각부터는 게시하지 않습니다.
      </p>

      <form onSubmit={(event) => {
        event.preventDefault()
        // Dispatch manually so React does not reset uncontrolled inputs after a rejected save.
        const data = new FormData(event.currentTarget)
        for (const key of ['auto_publish', 'image_variation_enabled', 'media_screen_enabled']) {
          data.set(key, data.has(key) ? 'on' : 'off')
        }
        startTransition(() => action(data))
      }}>
        <input type="hidden" name="version" value={version} />
        <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3">
        <div className="grid gap-3 md:grid-cols-2">
          <Field
            label="하루 본글 계획 (최소)"
            htmlFor="posts_per_day_min"
            hint="0이면 그날 아무것도 올리지 않을 수 있습니다"
          >
            <Input
              id="posts_per_day_min"
              name="posts_per_day_min"
              type="number"
              min={0}
              max={10}
              defaultValue={settings.posts_per_day_min}
            />
          </Field>
          <Field label="하루 본글 상한 (최대)" htmlFor="posts_per_day_max" hint="수동 게시 포함. 0이면 본글 게시를 멈춥니다.">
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
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          <Field label="게시 시작 시각" htmlFor="active_hours_start" hint="Asia/Seoul 기준">
            <Select
              id="active_hours_start"
              name="active_hours_start"
              value={start}
              onChange={(e) => setStart(Number(e.target.value))}
            >
              {HOURS.slice(0, 24).map((h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}:00
                </option>
              ))}
            </Select>
          </Field>
          <Field label="게시 종료 시각" htmlFor="active_hours_end">
            <Select
              id="active_hours_end"
              name="active_hours_end"
              value={end}
              onChange={(e) => setEnd(Number(e.target.value))}
            >
              {HOURS.slice(1).map((h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}:00
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="본글 간 최소 간격 (분)"
            htmlFor="min_gap_minutes"
            hint="연달아 올려 스팸처럼 보이는 것을 막습니다"
          >
            <Input
              id="min_gap_minutes"
              name="min_gap_minutes"
              type="number"
              min={0}
              max={720}
              value={gap}
              onChange={(e) => setGap(Number(e.target.value))}
            />
          </Field>
        </div>

        {infeasible ? (
          <Alert tone="warn" title="지금 조합으로는 배치가 불가능합니다">
            허용 시간대 {end - start}시간에 {gap}분 간격이면 최대 {feasibleMax}개까지만 넣을 수
            있습니다. 개수를 {feasibleMax}개 이하로 줄이거나 간격·시간대를 조정하세요.
          </Alert>
        ) : null}

        <Field
          label="답글 확인 주기 (분)"
          htmlFor="reply_check_interval_min"
          hint="실시간이 아니라 주기적으로 확인합니다. 기본 60분."
        >
          <Input
            id="reply_check_interval_min"
            name="reply_check_interval_min"
            type="number"
            min={10}
            max={1440}
            defaultValue={settings.reply_check_interval_min}
            className="md:max-w-[200px]"
          />
        </Field>

        <div className="grid gap-3 md:grid-cols-2">
          <Field
            label="질문글 비율 (%)"
            htmlFor="question_post_ratio"
            hint="자동 글 생성에서 질문 소재를 선택할 비율입니다. 모든 글에 질문을 붙이지는 않습니다."
          >
            <Input
              id="question_post_ratio"
              name="question_post_ratio"
              type="number"
              min={0}
              max={100}
              defaultValue={Math.round(settings.question_post_ratio * 100)}
            />
          </Field>
          <Field
            label="사진·영상 첨부 비율 (%)"
            htmlFor="media_post_ratio"
            hint="선택 가능한 미디어가 없으면 텍스트 전용으로 만듭니다. 사진은 검증된 변형본이 필요합니다."
          >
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

        <div className="rounded-[var(--radius-md)] border border-border bg-muted p-2.5">
          <Checkbox
            name="auto_publish"
            label="자동 게시 모드"
            description="스케줄러가 생성한 글은 검토 필요 사유가 없으면 자동 승인됩니다. 게시 제한·첨부 검증을 통과해야 게시되며, 수동 생성·직접 작성은 별도 승인이 필요합니다. 이 설정만으로 스케줄러가 켜지지는 않습니다."
            defaultChecked={settings.auto_publish}
          />
        </div>

        <hr className="border-border" />

        <CardTitle icon={Wand2}>이미지 변형</CardTitle>
        <Checkbox
          name="image_variation_enabled"
          label="Azure OpenAI로 사진 변형 만들기"
          description="사진은 검증된 변형본만 게시합니다. 끄거나 변형에 실패해도 원본으로 대신 게시하지 않습니다."
          defaultChecked={settings.image_variation_enabled}
        />
        <Field
          label="변형 프롬프트"
          htmlFor="image_variation_prompt"
          hint="얼굴·체형·옷차림을 바꾸지 말라고 명시하는 편이 안전합니다."
        >
          <Textarea
            id="image_variation_prompt"
            name="image_variation_prompt"
            rows={3}
            defaultValue={settings.image_variation_prompt}
            maxLength={4000}
          />
        </Field>

        <hr className="border-border" />

        <CardTitle icon={ScanEye}>게시 전 사진 검사</CardTitle>
        <Checkbox
          name="media_screen_enabled"
          label="사진을 게시에 쓰기 전에 내용을 검사"
          description="대한항공이 아닌 항공사 승무복, 본인이 아닌 이름이 읽히는 사진을 게시에서 제외합니다. 파일은 옮기지 않습니다. 브랜드·번호판·술·얼굴은 막지 않습니다. 꺼도 검증된 변형본만 게시합니다."
          defaultChecked={settings.media_screen_enabled}
        />
        <Field
          label="추가 차단 규칙"
          htmlFor="media_screen_extra_rules"
          hint="한 줄에 하나씩. 검사 프롬프트 뒤에 그대로 붙습니다. 예: 특정 지역이 드러나는 간판이 보이면 막는다."
        >
          <Textarea
            id="media_screen_extra_rules"
            name="media_screen_extra_rules"
            rows={3}
            defaultValue={settings.media_screen_extra_rules}
            maxLength={2000}
          />
        </Field>

        {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}

        <div>
          <SubmitButton icon={Save} disabled={saving}>{saving ? '저장 중...' : '설정 저장'}</SubmitButton>
        </div>
        </fieldset>
      </form>
    </Card>
  )
}
