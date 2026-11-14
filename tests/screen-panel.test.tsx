// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../src/components/dashboard-status', () => ({ useDashboardStatus: () => actions.bulkProgress }))
vi.mock('../src/app/media/actions', () => ({
  bulkProgress: vi.fn(async () => ({ categorize: { running: false, total: 0, done: 0, failed: 0 }, screen: { running: false, remaining: 0 } })),
  screenAll: vi.fn(), categorizeAll: vi.fn(), cancelCategorize: vi.fn(), cancelScreenAll: vi.fn(),
}))
const { ScreenPanel } = await import('../src/app/media/screen-panel')
const actions = await import('../src/app/media/actions')
afterEach(cleanup)

const props = { blocked: 0, enabled: true, claudeReady: true, running: false, uncategorized: 0, categorizing: false }

it('puts the screening button in a highlighted box while photos wait, and hides it when none do', () => {
  const view = render(<ScreenPanel {...props} pending={1911} />)
  expect(screen.getByText('검사 대기 1911장')).toBeDefined()
  expect(screen.getByText(/카테고리가 매겨집니다/)).toBeDefined()
  const button = screen.getByRole('button', { name: '미검사 1911장 검사' }) as HTMLButtonElement
  expect(button.disabled).toBe(false)
  expect(button.className).toContain('bg-accent')
  view.rerender(<ScreenPanel {...props} pending={0} />)
  expect(screen.queryByRole('button', { name: /장 검사/ })).toBeNull()
})

it('shows how many of the total it has screened while running, and cancels on the same spot', async () => {
  vi.useRealTimers()
  const actions = await import('../src/app/media/actions')
  vi.mocked(actions.bulkProgress).mockResolvedValue({
    categorize: { running: false, total: 0, done: 0, failed: 0 },
    screen: { running: true, remaining: 1571, total: 1911, done: 338, failed: 2, cancelling: false, waitingUntil: null, stopped: null },
  })
  vi.mocked(actions.cancelScreenAll).mockResolvedValue({ ok: true, message: 'stopping' })
  const { act, fireEvent } = await import('@testing-library/react/pure')
  render(<ScreenPanel {...props} pending={1911} running />)
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  expect(screen.getByText('검사 중 — 338 / 1911장')).toBeDefined()
  expect(screen.getByText(/실패 2장/)).toBeDefined()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '검사 취소' })) })
  expect(actions.cancelScreenAll).toHaveBeenCalledOnce()
  // 성공 알림은 띄우지 않는다
  expect(screen.queryByText('stopping')).toBeNull()
})

it('says why the last bulk run stopped, so a Bedrock outage is not a silent stall', () => {
  render(<ScreenPanel {...props} pending={1747} stopped="Bedrock 과부하가 이어져 검사를 멈췄습니다." />)
  expect(screen.getByText('Bedrock 과부하가 이어져 검사를 멈췄습니다.')).toBeDefined()
  expect(screen.getByRole('button', { name: '미검사 1747장 검사' })).toBeDefined()
})
