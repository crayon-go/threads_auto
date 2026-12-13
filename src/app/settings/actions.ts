'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { getSettings, setSettings } from '@/lib/settings'
import { getDb } from '@/lib/db'
import { hasCompleteEditForm, SCHEDULE_EDIT_FIELDS, scheduleEditVersion } from '@/lib/services/edit-versions'
import { logInfo, logWarn } from '@/lib/activity-log'
import { coupangPerDay, feedDailyMax, MAX_COUPANG_PER_DAY } from '@/lib/feed-cap'

export type ActionResult = { ok: boolean; message: string; version?: string }

const integer = (min: number, max: number) =>
  z.string().trim().min(1).transform(Number).pipe(z.number().int().min(min).max(max))
const checkbox = z.enum(['on', 'off']).transform((value) => value === 'on')

const scheduleSchema = z
  .object({
    posts_per_day_min: integer(0, 10),
    posts_per_day_max: integer(0, 10),
    active_hours_start: integer(0, 23),
    active_hours_end: integer(1, 24),
    min_gap_minutes: integer(0, 720),
    reply_check_interval_min: integer(10, 1440),
    // 사진·영상 글, 질문글, 승무원 소재 — N일에 M개 (2026-11-28 비율에서 바꿈). 일수 0 = 끔
    media_every_days: integer(0, 7),
    media_count: integer(1, 5),
    question_every_days: integer(0, 7),
    question_count: integer(1, 5),
    crew_every_days: integer(0, 7),
    crew_count: integer(1, 5),
    // 쿠팡글 — N일에 M개. 일수 0 = 끔. 화면은 '하루 N개' 로 고른다 (2026-12-13 대개편 — 하루 10개)
    coupang_every_days: integer(0, 7),
    coupang_count: integer(1, MAX_COUPANG_PER_DAY),
    // 스하리 프로젝트·기내 TMI 시리즈 — N일에 M개 (2026-12-06 'N일에 한 번' 에서 바꿈). 일수 0 = 끔
    shari_every_days: integer(0, 7),
    shari_count: integer(1, 5),
    cabin_every_days: integer(0, 7),
    cabin_count: integer(1, 5),
    auto_publish: checkbox,
    image_variation_enabled: checkbox,
    image_variation_prompt: z.string().trim().max(4000),
    media_screen_enabled: checkbox,
    media_screen_extra_rules: z.string().trim().max(2000),
    reply_auto_draft: checkbox,
    reply_auto_publish: checkbox,
    reply_lookback_days: integer(1, 60),
    reply_gap_min_minutes: integer(1, 30),
    reply_gap_max_minutes: integer(1, 30),
  })
  .refine((v) => v.posts_per_day_min <= v.posts_per_day_max, {
    message: '하루 일상글 수의 최소값이 최대값보다 큽니다.',
  })
  .refine((v) => v.active_hours_start < v.active_hours_end, {
    message: '게시 허용 시간대의 시작이 종료보다 늦습니다.',
  })
  .refine((v) => v.reply_gap_min_minutes <= v.reply_gap_max_minutes, {
    message: '답글 간격의 최소값이 최대값보다 큽니다.',
  })

export async function saveSchedule(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  if (!hasCompleteEditForm(formData, SCHEDULE_EDIT_FIELDS)) {
    return { ok: false, message: '설정 입력 또는 편집 버전이 누락되었거나 잘못되었습니다. 입력을 보관한 뒤 페이지를 다시 여세요.' }
  }
  const parsed = scheduleSchema.safeParse(Object.fromEntries(
    SCHEDULE_EDIT_FIELDS.map((key) => [key, formData.get(key)]),
  ))

  if (!parsed.success) {
    const first = parsed.error.issues[0]
    return { ok: false, message: first?.message ?? '입력값을 확인하세요.' }
  }

  const data = parsed.data

  // 허용 시간대 폭에 최소 간격이 물리적으로 안 들어가는 조합을 막는다.
  // 슬롯 N개를 gap 간격으로 놓으려면 (N-1) * gap 이 시간대 안에 들어가야 한다.
  const windowMinutes = (data.active_hours_end - data.active_hours_start) * 60 - 1
  // 일상글 최대 + 쿠팡글 하루 몫이 다 들어가야 한다 (2026-12-13 대개편)
  const needed = Math.max(0, feedDailyMax(data) - 1) * data.min_gap_minutes
  if (needed > windowMinutes) {
    const feasible = Math.floor(windowMinutes / Math.max(1, data.min_gap_minutes)) + 1
    return {
      ok: false,
      message:
        `허용 시간대(${data.active_hours_end - data.active_hours_start}시간)에 ` +
        `${data.min_gap_minutes}분 간격으로는 최대 ${feasible}개까지만 배치할 수 있습니다. ` +
        '개수를 줄이거나 간격·시간대를 조정하세요.',
    }
  }

  // 입력할 때마다 자동 저장하므로, 경고는 값이 실제로 바뀐 저장에서만 남긴다 (매번 남기면 활동 기록을 덮는다)
  const before = getSettings()
  const version = getDb().transaction(() => {
    if (scheduleEditVersion(getSettings({ strict: true })) !== formData.get('version')) return null
    setSettings(data)
    return scheduleEditVersion(getSettings({ strict: true }))
  }).immediate()
  if (!version) {
    return { ok: false, message: '다른 곳에서 게시 설정을 변경했습니다. 입력은 유지했습니다. 입력을 보관한 뒤 페이지를 다시 열어 최신 설정과 비교하세요.' }
  }
  if (data.auto_publish && !before.auto_publish) {
    logWarn('settings', '자동 게시 모드가 켜졌습니다. 이후 생성된 글은 승인 없이 게시됩니다.')
  }
  if (data.reply_auto_publish && !before.reply_auto_publish) {
    logWarn('settings', '답글 자동 게시가 켜졌습니다. 자동으로 만든 답글 초안은 승인 없이 올라갑니다.')
  }
  if (!data.media_screen_enabled && before.media_screen_enabled) {
    logWarn('settings', '사진 검사가 꺼졌습니다. 이후 넣는 사진은 검사 없이 게시에 쓰입니다.')
  }
  logInfo('settings', '게시 설정 저장', {
    perDay: `${data.posts_per_day_min}~${data.posts_per_day_max}`,
    coupangPerDay: coupangPerDay(data),
    hours: `${data.active_hours_start}-${data.active_hours_end}`,
    gap: data.min_gap_minutes,
  })
  revalidatePath('/settings')
  revalidatePath('/schedule')
  revalidatePath('/')
  return { ok: true, version, message: '저장했습니다. 게시 제한은 즉시 적용하고, 오늘의 기존 예약은 유지합니다. 새 하루 계획은 다음 날부터 적용합니다.' }
}

/* ── 운영 스위치 ──────────────────────────────────────────────
 * 예전에는 .env.local 을 고치고 서버를 재시작해야 했던 것들. 고르는 즉시 저장하고 반영한다.
 * 키·비밀값은 여기서 다루지 않는다 (.env.local 유지). */

const operationSchema = z.object({
  scheduler_enabled: z.boolean(),
  reply_scheduler_enabled: z.boolean(),
  // 사진 자동 검사 (미디어 메뉴) — 두 자동화와 따로
  media_screen_auto: z.boolean(),
  media_screen_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '검사 시각은 00:00~23:59 로 넣어 주세요.'),
  // 사진 자동 변형 (미디어 메뉴) — 켜고 끄기, 간격(분), 쉬지 않고 차례대로
  variation_auto: z.boolean(),
  variation_continuous: z.boolean(),
  variation_gap_min: z.number().int().min(1, '간격은 1분 이상이어야 합니다.').max(240, '간격은 240분 이하로 넣어 주세요.'),
  variation_gap_max: z.number().int().min(1, '간격은 1분 이상이어야 합니다.').max(240, '간격은 240분 이하로 넣어 주세요.'),
  threads_mock: z.boolean(),
  media_host: z.enum(['r2', 'tunnel']),
  // 비우면 터널을 쓸 수 없다. 자격증명·쿼리가 붙은 주소는 받지 않는다
  public_base_url: z.string().trim().max(300).refine((value) => {
    if (!value) return true
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
    } catch {
      return false
    }
  }, '터널 주소는 https:// 로 시작하는 주소만 넣을 수 있습니다.'),
  image_provider: z.enum(['ftllab', 'azure']),
  image_deployments: z.enum(['gpt-image-2.5-sunburst,gpt-image-2.5-flare', 'gpt-image-2.5-flare,gpt-image-2.5-sunburst']),
}).partial()

export type OperationPatch = z.input<typeof operationSchema>

export async function updateOperationAction(patch: OperationPatch): Promise<ActionResult> {
  const parsed = operationSchema.safeParse(patch)
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? '값을 확인하세요.' }
  const data = parsed.data
  if (Object.keys(data).length === 0) return { ok: false, message: '바꿀 값이 없습니다.' }
  if (data.variation_gap_min !== undefined || data.variation_gap_max !== undefined) {
    const current = getSettings()
    const lo = data.variation_gap_min ?? current.variation_gap_min
    const hi = data.variation_gap_max ?? current.variation_gap_max
    if (lo > hi) return { ok: false, message: '간격의 최소가 최대보다 큽니다.' }
  }
  setSettings(data)
  logInfo('settings', '운영 설정 변경', data)

  let message = '저장했습니다.'
  const variationKeys = ['variation_auto', 'variation_continuous', 'variation_gap_min', 'variation_gap_max'] as const
  if (variationKeys.some((k) => data[k] !== undefined)) {
    // 켜거나 간격을 바꾸면 다음 장을 지금 기준으로 다시 잡는다 — 예전 간격으로 잡힌 먼 시각을 기다리지 않게
    setSettings({ variation_next_at: '' })
    const s = getSettings()
    message = data.variation_auto === false ? '사진 자동 변형을 껐습니다. 진행 중인 장은 끝까지 만듭니다.'
      : data.variation_auto ? `사진 자동 변형을 켰습니다 (${s.variation_continuous ? '쉬지 않고 차례대로' : `${s.variation_gap_min}~${s.variation_gap_max}분마다`}).`
      : data.variation_continuous !== undefined ? (data.variation_continuous ? '쉬지 않고 차례대로 만듭니다.' : `${s.variation_gap_min}~${s.variation_gap_max}분마다 만듭니다.`)
      : `간격을 ${s.variation_gap_min}~${s.variation_gap_max}분으로 바꿨습니다.`
    revalidatePath('/', 'layout')
    return { ok: true, message }
  }
  if (data.media_screen_auto !== undefined || data.media_screen_time !== undefined) {
    const scheduler = await import('@/lib/scheduler')
    const { isSchedulerEnabled } = await import('@/lib/env')
    if (isSchedulerEnabled() && !scheduler.isSchedulerRunning()) scheduler.startScheduler()
    if (!isSchedulerEnabled() && scheduler.isSchedulerRunning()) await scheduler.stopScheduler()
    message = data.media_screen_auto === undefined ? `사진 자동 검사 시각을 ${data.media_screen_time} 로 바꿨습니다.`
      : data.media_screen_auto ? '사진 자동 검사를 켰습니다.' : '사진 자동 검사를 껐습니다. 사진 검사 버튼으로는 계속 검사할 수 있습니다.'
    revalidatePath('/', 'layout')
    return { ok: true, message }
  }
  if (data.scheduler_enabled !== undefined || data.reply_scheduler_enabled !== undefined) {
    // 둘 중 하나라도 켜져 있으면 스케줄러를 돌리고, 각 잡은 돌 때마다 자기 스위치를 본다
    const scheduler = await import('@/lib/scheduler')
    const { isSchedulerEnabled } = await import('@/lib/env')
    if (isSchedulerEnabled() && !scheduler.isSchedulerRunning()) scheduler.startScheduler()
    if (!isSchedulerEnabled() && scheduler.isSchedulerRunning()) await scheduler.stopScheduler()
    const name = data.scheduler_enabled !== undefined ? '게시글 자동화' : '댓글 자동화'
    const on = data.scheduler_enabled ?? data.reply_scheduler_enabled
    message = on ? `${name}를 켰습니다.` : `${name}를 껐습니다. 이미 돌던 작업은 끝까지 마칩니다.`
  }
  revalidatePath('/', 'layout')
  return { ok: true, message }
}
