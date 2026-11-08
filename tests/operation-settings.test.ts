import { beforeEach, expect, it, vi } from 'vitest'
import { getSettings } from '@/lib/settings'
import { updateOperationAction } from '../src/app/settings/actions'

const scheduler = vi.hoisted(() => {
  let running = false
  return {
    isSchedulerRunning: vi.fn(() => running),
    startScheduler: vi.fn(() => { running = true }),
    stopScheduler: vi.fn(async () => { running = false }),
    reset: () => { running = false },
  }
})
vi.mock('@/lib/scheduler', () => scheduler)
// 스위치는 실제 설정을 읽는다 — 둘 중 하나라도 켜져 있으면 스케줄러가 돈다
vi.mock('@/lib/env', async () => {
  const { getSettings } = await import('@/lib/settings')
  return {
    isMockMode: () => false,
    isPostAutomationEnabled: () => getSettings().scheduler_enabled,
    isReplyAutomationEnabled: () => getSettings().reply_scheduler_enabled,
    isSchedulerEnabled: () => getSettings().scheduler_enabled || getSettings().reply_scheduler_enabled,
  }
})

beforeEach(() => {
  scheduler.reset()
  scheduler.startScheduler.mockClear()
  scheduler.stopScheduler.mockClear()
})

it('starts and stops the scheduler immediately and remembers the choice', async () => {
  expect(getSettings().scheduler_enabled).toBe(false)
  expect(await updateOperationAction({ scheduler_enabled: true })).toMatchObject({ ok: true, message: '게시글 자동화를 켰습니다.' })
  expect(scheduler.startScheduler).toHaveBeenCalledOnce()
  expect(getSettings().scheduler_enabled).toBe(true)
  // Turning it on again does not register the jobs twice.
  await updateOperationAction({ scheduler_enabled: true })
  expect(scheduler.startScheduler).toHaveBeenCalledOnce()

  expect(await updateOperationAction({ scheduler_enabled: false })).toMatchObject({ ok: true })
  expect(scheduler.stopScheduler).toHaveBeenCalledOnce()
  expect(getSettings().scheduler_enabled).toBe(false)
})

it('keeps the scheduler running while either automation is on', async () => {
  await updateOperationAction({ scheduler_enabled: true })
  expect(await updateOperationAction({ reply_scheduler_enabled: true })).toMatchObject({ ok: true, message: '댓글 자동화를 켰습니다.' })
  expect(scheduler.startScheduler).toHaveBeenCalledOnce()
  // 게시글만 꺼도 댓글 자동화가 켜져 있으니 멈추지 않는다
  await updateOperationAction({ scheduler_enabled: false })
  expect(scheduler.stopScheduler).not.toHaveBeenCalled()
  expect(getSettings()).toMatchObject({ scheduler_enabled: false, reply_scheduler_enabled: true })
  await updateOperationAction({ reply_scheduler_enabled: false })
  expect(scheduler.stopScheduler).toHaveBeenCalledOnce()
})

it('saves the other switches without touching the scheduler', async () => {
  await updateOperationAction({ threads_mock: true, media_host: 'tunnel', public_base_url: 'https://synthetic.trycloudflare.com',
    image_provider: 'azure', image_deployments: 'gpt-image-2.5-flare,gpt-image-2.5-sunburst' })
  expect(getSettings()).toMatchObject({ threads_mock: true, media_host: 'tunnel', public_base_url: 'https://synthetic.trycloudflare.com',
    image_provider: 'azure', image_deployments: 'gpt-image-2.5-flare,gpt-image-2.5-sunburst' })
  expect(scheduler.startScheduler).not.toHaveBeenCalled()
  expect(scheduler.stopScheduler).not.toHaveBeenCalled()
})

it.each(['http://synthetic.trycloudflare.com', 'https://user:pass@synthetic.trycloudflare.com', 'https://synthetic.trycloudflare.com/?k=v', 'not a url'])(
  'rejects an unsafe tunnel address %s', async (url) => {
    expect(await updateOperationAction({ public_base_url: url })).toMatchObject({ ok: false })
    expect(getSettings().public_base_url).toBe('')
  },
)

it('rejects values outside the offered choices', async () => {
  expect(await updateOperationAction({ media_host: 'ftp' as never })).toMatchObject({ ok: false })
  expect(await updateOperationAction({ image_deployments: 'other-model' as never })).toMatchObject({ ok: false })
  expect(await updateOperationAction({})).toMatchObject({ ok: false })
  expect(getSettings()).toMatchObject({ media_host: 'r2', image_deployments: 'gpt-image-2.5-sunburst,gpt-image-2.5-flare' })
})
