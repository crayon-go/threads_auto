// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { VariationTracker, useVariationJob } from '../src/app/media/variation-tracker'
import type { VariationProgress } from '../src/lib/services/variation-queue'

const mocks = vi.hoisted(() => ({ read: vi.fn(), router: { refresh: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router }))
vi.mock('../src/components/dashboard-status', () => ({ useDashboardStatus: () => mocks.read }))
vi.mock('../src/app/media/actions', () => ({ cancelAllVariationsAction: vi.fn() }))
afterEach(cleanup)

function Job() {
  const { job, recent } = useVariationJob(1)
  return <p>{job ? job.state : recent?.message ?? 'idle'}</p>
}

it('updates progress through GET lookup and refreshes the library once when a job completes', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const initial: VariationProgress = { jobs: [{ assetId: 1, filename: 'test.jpg', state: 'running', position: 0, startedAt: Date.now(), refine: false }], recent: [], concurrency: 5 }
  mocks.read.mockResolvedValue(initial)
  render(<VariationTracker initial={initial}><Job /></VariationTracker>)
  await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
  expect(mocks.read).toHaveBeenCalledWith('variation')
  expect(screen.getByText('running')).toBeDefined()
  expect(mocks.router.refresh).not.toHaveBeenCalled()
  mocks.read.mockResolvedValue({ ...initial, jobs: [], recent: [{ assetId: 1, ok: true, message: 'completed', at: Date.now() }] })
  await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
  expect(screen.getByText('completed')).toBeDefined()
  expect(mocks.router.refresh).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
  expect(mocks.read).toHaveBeenCalledTimes(2)
})
