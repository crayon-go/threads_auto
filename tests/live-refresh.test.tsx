// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { LiveRefresh } from '../src/components/live-refresh'

const refresh = vi.hoisted(() => vi.fn())
const read = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('../src/components/dashboard-status', () => ({ useDashboardStatus: () => read }))
afterEach(cleanup)

it('polls without refreshing unchanged work, refreshes changed data and stops when work ends', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  read.mockResolvedValue({ active: true, revision: 'initial' })
  const view = render(<LiveRefresh active revision="initial" />)
  // Flush each transition before advancing to the next polling interval.
  for (let i = 0; i < 3; i++) {
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  }
  expect(read).toHaveBeenCalledTimes(3)
  expect(refresh).not.toHaveBeenCalled()
  read.mockResolvedValue({ active: true, revision: 'changed' })
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(refresh).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(refresh).toHaveBeenCalledTimes(1)
  read.mockResolvedValue({ active: false, revision: 'changed' })
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(refresh).toHaveBeenCalledTimes(2)
  view.rerender(<LiveRefresh active={false} revision="changed" />)
  await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
  expect(refresh).toHaveBeenCalledTimes(2)
})

it('skips hidden tabs and refreshes immediately when the tab becomes visible', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  read.mockResolvedValue({ active: true, revision: 'changed' })
  render(<LiveRefresh active revision="initial" />)
  await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
  expect(refresh).not.toHaveBeenCalled()
  visibility.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(refresh).toHaveBeenCalledTimes(1)
  cleanup()
  await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
  expect(refresh).toHaveBeenCalledTimes(1)
})
