// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { DashboardRefreshProvider, useDashboardRefresh } from '../src/components/dashboard-refresh'
import type { ReactNode } from 'react'

const router = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/' }))
afterEach(cleanup)
const wrapper = ({ children }: { children: ReactNode }) => <DashboardRefreshProvider>{children}</DashboardRefreshProvider>

it('coalesces nearby refresh requests and allows a later completion to refresh again', async () => {
  const { result } = renderHook(useDashboardRefresh, { wrapper })
  act(() => { result.current(); result.current(); result.current() })
  expect(router.refresh).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  expect(router.refresh).toHaveBeenCalledTimes(1)
  act(() => result.current())
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  expect(router.refresh).toHaveBeenCalledTimes(2)
})

it('cancels scheduled refreshes on unmount', async () => {
  const { result, unmount } = renderHook(useDashboardRefresh, { wrapper })
  act(() => result.current())
  unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(router.refresh).not.toHaveBeenCalled()
})

it('pauses automatic refresh on an internal menu click and recovers after a cancelled navigation', async () => {
  const { result } = renderHook(useDashboardRefresh, { wrapper })
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  const link = document.createElement('a')
  link.href = '/reply-queue'
  link.addEventListener('click', (event) => event.preventDefault())
  document.body.append(link)
  act(() => { result.current(); fireEvent.click(link) })
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(router.refresh).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(7100) })
  expect(router.refresh).toHaveBeenCalledTimes(1)
  link.remove()
})
