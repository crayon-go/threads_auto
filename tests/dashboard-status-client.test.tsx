// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { DashboardStatusProvider, useDashboardStatus } from '../src/components/dashboard-status'
import type { ReactNode } from 'react'

const router = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
afterEach(cleanup)
const wrapper = ({ children }: { children: ReactNode }) =>
  <DashboardStatusProvider url="/api/dashboard/status?e=123&s=signed">{children}</DashboardStatusProvider>

it('shares in-flight GETs for the same scope and requests fresh data after completion', async () => {
  let finish!: (response: Response) => void
  const fetcher = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve }))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useDashboardStatus, { wrapper })
  const one = result.current<{ running: boolean }>('scan')
  const two = result.current<{ running: boolean }>('scan')
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]).toMatchObject([
    '/api/dashboard/status?e=123&s=signed&scope=scan', { cache: 'no-store' },
  ])
  finish(new Response(JSON.stringify({ running: true })))
  expect(await one).toEqual({ running: true })
  expect(await two).toEqual({ running: true })
  const next = result.current('scan')
  expect(fetcher).toHaveBeenCalledTimes(2)
  finish(new Response(JSON.stringify({ running: false })))
  expect(await next).toEqual({ running: false })
})

it('renews expired status URLs and allows retry after lookup failure', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 403 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ active: false })))
  vi.stubGlobal('fetch', fetcher)
  const { result } = renderHook(useDashboardStatus, { wrapper })
  await act(async () => {
    await expect(result.current('background')).rejects.toThrow('403')
  })
  expect(router.refresh).toHaveBeenCalledTimes(1)
  expect(await result.current('background')).toEqual({ active: false })
})
