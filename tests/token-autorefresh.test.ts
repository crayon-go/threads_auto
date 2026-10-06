import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setSettings } from '@/lib/settings'
import { refreshTokenIfNeeded, startTokenAutoRefresh, tokenAutoRefreshState, AUTO_REFRESH_CHECK_MS } from '../src/lib/services/token-autorefresh'
import { tokenStatus } from '@/lib/services/token-status'
import { getSettings } from '@/lib/settings'

const mocks = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('@/lib/services/token-manager', () => ({ refreshTokenNow: mocks.refresh }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

beforeEach(() => {
  mocks.refresh.mockReset().mockResolvedValue({ ok: false, error: '만료까지 30일 남아 갱신을 건너뜁니다.' })
})
afterEach(() => {
  const s = globalThis.__threadsAutoTokenRefresh
  if (s) clearInterval(s.timer)
  globalThis.__threadsAutoTokenRefresh = undefined
})

it('checks on start and every six hours without the scheduler, never forcing a refresh', async () => {
  startTokenAutoRefresh()
  startTokenAutoRefresh() // HMR 로 다시 불려도 타이머는 하나
  expect(tokenAutoRefreshState()).toMatchObject({ running: true, lastCheckAt: null })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(false)
  expect(tokenAutoRefreshState().lastCheckAt).not.toBeNull()
  await vi.advanceTimersByTimeAsync(AUTO_REFRESH_CHECK_MS)
  expect(mocks.refresh).toHaveBeenCalledTimes(2)
})

it('skips the call entirely without a token', async () => {
  setSettings({ threads_access_token: '' })
  await refreshTokenIfNeeded()
  expect(mocks.refresh).not.toHaveBeenCalled()
})

it('tells the person the app refreshes from 14 days before expiry', () => {
  const now = Date.now()
  const at = (days: number) => new Date(now + days * 86_400_000 + 3_600_000).toISOString()
  setSettings({ token_obtained_at: new Date(now - 40 * 86_400_000).toISOString(), token_expires_at: at(30) })
  expect(tokenStatus(getSettings()).autoRefreshNote).toContain('만료 14일 이내가 되면 앱이 자동으로 갱신합니다 (16일 후부터')
  setSettings({ token_expires_at: at(10) })
  expect(tokenStatus(getSettings()).autoRefreshNote).toContain('6시간 안에 자동으로 갱신')
})
