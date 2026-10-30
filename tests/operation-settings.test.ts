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

beforeEach(() => {
  scheduler.reset()
  scheduler.startScheduler.mockClear()
  scheduler.stopScheduler.mockClear()
})

it('starts and stops the scheduler immediately and remembers the choice', async () => {
  expect(getSettings().scheduler_enabled).toBe(false)
  expect(await updateOperationAction({ scheduler_enabled: true })).toMatchObject({ ok: true, message: '스케줄러를 켰습니다.' })
  expect(scheduler.startScheduler).toHaveBeenCalledOnce()
  expect(getSettings().scheduler_enabled).toBe(true)
  // Turning it on again does not register the jobs twice.
  await updateOperationAction({ scheduler_enabled: true })
  expect(scheduler.startScheduler).toHaveBeenCalledOnce()

  expect(await updateOperationAction({ scheduler_enabled: false })).toMatchObject({ ok: true })
  expect(scheduler.stopScheduler).toHaveBeenCalledOnce()
  expect(getSettings().scheduler_enabled).toBe(false)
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
