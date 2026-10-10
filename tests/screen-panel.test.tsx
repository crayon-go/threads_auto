// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../src/app/media/actions', () => ({
  bulkProgress: vi.fn(async () => ({ categorize: { running: false, total: 0, done: 0, failed: 0 }, screen: { running: false, remaining: 0 } })),
  screenAll: vi.fn(), categorizeAll: vi.fn(), cancelCategorize: vi.fn(),
}))
const { ScreenPanel } = await import('../src/app/media/screen-panel')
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
