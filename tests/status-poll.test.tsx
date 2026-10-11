// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { useStatusPoll } from '../src/components/use-status-poll'
afterEach(cleanup)

it('never overlaps slow polls, waits after completion and stops on unmount', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  let finish!: () => void
  const poll = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
  const hook = renderHook(() => useStatusPoll(true, 1500, poll))
  expect(poll).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
  expect(poll).toHaveBeenCalledTimes(1)
  await act(async () => { finish() })
  await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
  expect(poll).toHaveBeenCalledTimes(2)
  hook.unmount()
  await act(async () => { finish(); await vi.advanceTimersByTimeAsync(6000) })
  expect(poll).toHaveBeenCalledTimes(2)
})

it('resumes hidden tabs and retries errors without creating duplicate timers', async () => {
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const poll = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
  renderHook(() => useStatusPoll(true, 1500, poll))
  await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
  expect(poll).not.toHaveBeenCalled()
  visible.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(poll).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
  expect(poll).toHaveBeenCalledTimes(2)
})
