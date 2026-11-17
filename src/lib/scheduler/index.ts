/**
 * node-cron 등록. 잡 본체는 jobs.ts 에 있다.
 *
 * 설계 근거 (node-cron 4.6 소스 확인 후)
 * - `schedule()` 은 내부에서 `task.start()` 를 부르므로 별도 start 호출이 필요 없다.
 * - `noOverlap: true` 는 진짜 in-process 가드다 — heartBeat 가 직전 실행이 pending 이면
 *   경고를 남기고 이번 틱을 건너뛴다. publisher 한 사이클이 30초~5분 걸려 2분 주기를
 *   넘길 수 있는데, 이것만으로 중복 실행이 막힌다(별도 락 불필요).
 * - `maxRandomDelay` 로 매 정각에 여러 잡이 동시에 깨어나는 것을 흩뜨린다.
 * - cron 표현식은 모두 `timezone: 'Asia/Seoul'` 로 해석된다.
 * - task id 가 중복되면 TaskRegistry 가 던지므로, HMR 재평가에 대비해
 *   globalThis 플래그로 한 번만 등록한다.
 */
import cron, { type ScheduledTask } from 'node-cron'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { TZ } from '@/lib/time'
import { isPostAutomationEnabled, isReplyAutomationEnabled, isScreenAutomationEnabled } from '@/lib/env'
import { getSetting } from '@/lib/settings'
import { JOBS, nextScreenRun, nextVariationRun, variationEvery, planToday, recoverStuckPublishing, type JobDef } from './jobs'
import { recoverStuckGeneration } from '@/lib/services/generation-recovery'

declare global {
  var __threadsAutoSchedulerStarted: boolean | undefined
  var __threadsAutoSchedulerTasks: Map<string, ScheduledTask> | undefined
}

/** 잡이 정각에 한꺼번에 몰리지 않게 흩뜨리는 폭 (ms) */
const JITTER_MS = 20_000

export type JobStatus = {
  name: string
  label: string
  /** 사람이 읽는 주기 표현 ('5분마다', '매일 00:05') */
  every: string
  description: string
  group: JobDef['group']
  /** 다음 실행 시각 (UTC ISO). 계산 불가하거나 스위치가 꺼져 있으면 null */
  nextRun: string | null
  running: boolean
  needs: JobDef['needs']
  /** 이 잡의 스위치가 켜져 있는지 */
  enabled: boolean
}

/**
 * 잡 하나를 예외 안전하게 감싼다.
 *
 * 잡이 던지면 node-cron 은 'execution:failed' 를 낼 뿐이고, 처리하지 않으면 원인이
 * 어디에도 남지 않는다. 여기서 반드시 activity_log 에 남겨 대시보드에서 보이게 한다.
 */
/** 이 잡의 스위치가 지금 켜져 있는지 — 스위치는 실행할 때마다 본다 (껐다 켜도 잡을 다시 등록하지 않는다) */
export function jobEnabled(job: Pick<JobDef, 'needs'>): boolean {
  const posts = isPostAutomationEnabled()
  const replies = isReplyAutomationEnabled()
  if (job.needs === 'screen') return isScreenAutomationEnabled()
  return job.needs === 'posts' ? posts : job.needs === 'replies' ? replies : posts || replies
}

function guard(job: JobDef): () => Promise<void> {
  return async () => {
    if (!jobEnabled(job)) return
    const started = Date.now()
    try {
      await job.run()
    } catch (err) {
      logError(
        'scheduler',
        `${job.label}(${job.name}) 실행 중 오류: ${err instanceof Error ? err.message : String(err)}`,
        { stack: err instanceof Error ? err.stack : undefined },
      )
      return
    }
    // 오래 걸린 잡만 기록한다 — 2분마다 도는 잡의 정상 로그로 이력을 덮지 않기 위해
    const ms = Date.now() - started
    if (ms > 60_000) {
      logInfo('scheduler', `${job.label} 완료 (${Math.round(ms / 1000)}초)`)
    }
  }
}

export function startScheduler(): void {
  if (globalThis.__threadsAutoSchedulerStarted) {
    logWarn('scheduler', '이미 실행 중이라 중복 등록을 건너뜁니다')
    return
  }
  globalThis.__threadsAutoSchedulerStarted = true

  const tasks = new Map<string, ScheduledTask>()
  for (const job of JOBS) {
    try {
      const task = cron.schedule(job.cron, guard(job), {
        name: job.name,
        timezone: TZ,
        // 한 잡의 이전 실행이 아직 돌고 있으면 이번 틱을 건너뛴다
        noOverlap: true,
        maxRandomDelay: job.exact ? 0 : JITTER_MS,
        // 서버를 재시작한 직후 "놓친 실행" 경고가 쏟아지는 것을 막는다
        suppressMissedWarning: true,
      })
      tasks.set(job.name, task)
    } catch (err) {
      logError(
        'scheduler',
        `${job.label}(${job.name}) 등록 실패 — 이 잡은 실행되지 않습니다: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  globalThis.__threadsAutoSchedulerTasks = tasks

  logInfo('scheduler', `스케줄러 시작 — 잡 ${tasks.size}개 등록`, {
    jobs: [...tasks.keys()],
  })

  // 부팅 직후 따라잡기. cron 틱을 기다리지 않고 지금 해야 하는 것만 한다.
  void catchUp()
}

/**
 * 서버가 꺼져 있는 동안 놓친 것을 부팅 직후에 만회한다.
 *
 * 맥이 자거나 재시작하는 일이 흔하므로, 00:05 를 지나 켜졌을 때 그날 계획이 아예
 * 없는 상태를 그냥 두면 하루를 통째로 건너뛴다. `last_planned_date` 가 있으니
 * 이미 계획한 날에는 아무 일도 하지 않는다.
 *
 * 나머지 잡(생성·게시·스캔)은 2~10분 안에 첫 틱이 돌아오므로 굳이 당기지 않는다.
 * 게시 결과 불명과 30분 넘게 중단된 생성은 로컬 상태만 복구한다. 실제 게시를 당기지 않는다.
 */
async function catchUp(): Promise<void> {
  // One recovery failure must not silently skip the other local recovery steps.
  for (const run of [recoverStuckPublishing, recoverStuckGeneration, ...(isPostAutomationEnabled() ? [planToday] : [])]) {
    try {
      await run()
    } catch (err) {
      logError('scheduler', `부팅 직후 ${run.name} 실패: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * 등록된 잡을 모두 해제한다. 설정 화면의 스케줄러 스위치를 끌 때 부른다.
 * 이미 돌고 있는 실행은 끊지 않는다 — 게시 도중에 멈추면 결과를 알 수 없게 된다.
 */
export async function stopScheduler(): Promise<void> {
  const tasks = globalThis.__threadsAutoSchedulerTasks
  for (const [name, task] of tasks ?? []) {
    try {
      await task.destroy()
    } catch (err) {
      logWarn('scheduler', `${name} 해제 실패: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  globalThis.__threadsAutoSchedulerTasks = undefined
  globalThis.__threadsAutoSchedulerStarted = false
  logInfo('scheduler', '스케줄러 정지')
}

/** 설정 화면에서 등록된 잡과 다음 실행 시각을 보여주기 위한 조회 */
export function schedulerStatus(): JobStatus[] {
  const tasks = globalThis.__threadsAutoSchedulerTasks
  return JOBS.map((job) => {
    const task = tasks?.get(job.name)
    let nextRun: string | null = null
    try {
      // 정지된 잡은 null 을 준다
      nextRun = task?.getNextRun()?.toISOString() ?? null
    } catch {
      nextRun = null
    }
    const enabled = jobEnabled(job)
    // 사진 검사는 5분마다 보지만 실제로는 하루 한 번, 정한 시각에 돈다
    if (job.name === 'media-screener' && task) nextRun = nextScreenRun().toISOString()
    if (job.name === 'variation-maker' && task) nextRun = nextVariationRun()?.toISOString() ?? null
    return {
      name: job.name,
      label: job.label,
      every: job.name === 'media-screener' ? `매일 ${getSetting('media_screen_time')}` : job.name === 'variation-maker' ? variationEvery() : job.every,
      description: job.description,
      group: job.group,
      nextRun: enabled ? nextRun : null,
      running: Boolean(task),
      needs: job.needs,
      enabled,
    }
  })
}

/** 스케줄러가 이 프로세스에서 실제로 돌고 있는지 (ENABLE_SCHEDULER 설정값과 별개) */
export function isSchedulerRunning(): boolean {
  return Boolean(globalThis.__threadsAutoSchedulerStarted)
}

/** 두 자동화가 지금 실제로 돌고 있는지 — 스위치가 켜져 있고 스케줄러가 이 프로세스에서 돌 때 */
export function automationRunning(): { posts: boolean; replies: boolean } {
  const on = isSchedulerRunning()
  return { posts: on && isPostAutomationEnabled(), replies: on && isReplyAutomationEnabled() }
}
