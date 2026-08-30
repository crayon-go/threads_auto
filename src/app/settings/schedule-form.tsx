'use client'

import { useActionState, useState } from 'react'
import { CalendarClock, Save, ScanEye, Wand2 } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Checkbox, Field, Input, Select, Textarea } from '@/components/form'
import { SubmitButton } from '@/components/button'
import { saveSchedule, type ActionResult } from './actions'
import type { PublicSettings } from '@/lib/settings'

const HOURS = Array.from({ length: 25 }, (_, i) => i)

// props 는 RSC 페이로드로 HTML 에 직렬화된다 → 시크릿이 빠진 PublicSettings 만 받는다
export function ScheduleForm({ settings }: { settings: PublicSettings }) {
  const [state, action] = useActionState<ActionResult | null, FormData>(saveSchedule, null)

  // 서버에서도 같은 규칙을 검증하지만, 저장 전에 미리 보여 준다
  const [start, setStart] = useState(settings.active_hours_start)
  const [end, setEnd] = useState(settings.active_hours_end)
  const [gap, setGap] = useState(settings.min_gap_minutes)
  const [max, setMax] = useState(settings.posts_per_day_max)

  const windowMinutes = Math.max(0, (end - start) * 60)
  const feasibleMax = gap > 0 ? Math.floor(windowMinutes / gap) + 1 : max
  const infeasible = end > start && max > feasibleMax

  return (
    <Card as="section">
      <CardTitle icon={CalendarClock}>게시 스케줄</CardTitle>

      <form action={action} className="flex flex-col gap-3">
        <div className="grid gap-3 md:grid-cols-2">
          <Field
            label="하루 게시 개수 (최소)"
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
          <Field label="하루 게시 개수 (최대)" htmlFor="posts_per_day_max">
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
            label="게시 간 최소 간격 (분)"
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
            hint="질문글이 답글을 가장 많이 끌어옵니다. 계정 활성화 단계에서는 40% 정도를 권합니다."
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
            hint="media/inbox 가 비어 있으면 자동으로 텍스트 전용이 됩니다."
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
            description="켜면 생성된 글이 승인 없이 바로 게시됩니다. 처음에는 끈 상태로 두고 결과물을 확인하세요."
            defaultChecked={settings.auto_publish}
          />
        </div>

        <hr className="border-border" />

        <CardTitle icon={Wand2}>이미지 변형</CardTitle>
        <Checkbox
          name="image_variation_enabled"
          label="gpt-image-2로 사진 변형 후 게시"
          description="끄면 원본 사진을 그대로 올립니다. 변형이 안전 필터에 걸리면 자동으로 원본을 씁니다."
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
          description="대한항공이 아닌 항공사 승무복, 본인이 아닌 이름이 읽히는 사진만 걸러 media/blocked 로 격리합니다. 브랜드·번호판·술·얼굴은 막지 않습니다. 끄면 넣은 사진이 검사 없이 게시에 쓰입니다."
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

        <hr className="border-border" />

        <Field
          label="키워드"
          htmlFor="keywords"
          hint="줄바꿈 또는 콤마로 구분. 앱 심사 승인 후 키워드 소통 기능에서 사용됩니다."
        >
          <Textarea
            id="keywords"
            name="keywords"
            rows={3}
            defaultValue={(settings.keywords ?? []).join('\n')}
            className="font-mono text-xs"
          />
        </Field>

        {state ? <Alert tone={state.ok ? 'success' : 'danger'}>{state.message}</Alert> : null}

        <div>
          <SubmitButton icon={Save}>설정 저장</SubmitButton>
        </div>
      </form>
    </Card>
  )
}
