// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import HomePage from '../src/app/page'
import { HeaderStatus } from '../src/components/header-status'
import { TokenForm } from '../src/app/settings/token-form'
import { clearTokenAction } from '../src/app/settings/token-actions'
import { DEFAULT_SETTINGS } from '../src/lib/default-settings'
import { tokenStatus } from '../src/lib/services/token-status'

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), schedule: vi.fn(), pause: vi.fn(), blockedAt: vi.fn(), mock: vi.fn(),
  limit: vi.fn(), clearToken: vi.fn(), saveToken: vi.fn(), refreshTokenNow: vi.fn(),
  refreshProfileInfo: vi.fn(), revalidate: vi.fn(), schedulerRunning: vi.fn(() => false),
}))
vi.mock('@/lib/scheduler', () => ({
  isSchedulerRunning: mocks.schedulerRunning,
  automationRunning: () => ({ posts: mocks.schedulerRunning(), replies: false }),
}))
vi.mock('@/lib/settings', () => ({ getSettings: mocks.settings, hasToken: () => true }))
vi.mock('@/lib/env', () => ({
  isMockMode: mocks.mock,
  integrationReadiness: () => ({ metaApp: true, anthropic: true, r2: true }),
}))
vi.mock('@/lib/api-block', () => ({ apiPause: mocks.pause, apiBlockedAt: mocks.blockedAt }))
vi.mock('@/lib/services/queue', () => ({
  todaysSchedule: mocks.schedule, countByStatus: () => ({ pending: 0, failed: 0 }), getPendingCount: () => 0,
}))
vi.mock('@/lib/services/persona', () => ({ getPersona: () => ({ name: 'Test' }) }))
vi.mock('@/lib/activity-log', () => ({ recentLogs: () => [] }))
vi.mock('@/lib/db', () => ({ getDb: () => ({ prepare: () => ({ get: () => undefined }) }) }))
// 홈의 진행 현황 — 오늘 날짜 경계 계산은 tests/schedule-overview.test.ts 가 본다
vi.mock('@/lib/services/schedule-overview', () => ({
  coupangPendingApproval: () => [],
  postStage: () => ({ label: '게시됨', tone: 'done' }),
  scheduleOverview: () => ({
    dayKey: '2026-01-15', planned: true, target: 3, posts: [
      { id: 1, at: '2026-01-15T01:00:00.000Z', coupang: false, status: 'published', text: '오늘 글', title: null, generating: false, queued: false, error: null },
      { id: 2, at: '2026-01-15T03:00:00.000Z', coupang: true, status: 'published', text: '쿠팡 글', title: '우산', generating: false, queued: false, error: null },
    ],
    replies: [], running: [], waiting: { posts: 0, replies: 0, publishQueue: 0 }, coupangPending: [],
    lastReplyCheck: null, nextReplyCheck: null, freshReplyCheck: false, held: { replies: 0, resumeAt: null }, activity: [],
  }),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
vi.mock('@/lib/services/threads-error', () => ({ ACCESS_BLOCKED_INFO: { summary: 'Access paused', actions: [] } }))
vi.mock('@/lib/clients/threads', () => ({ getPublishingLimit: mocks.limit }))
vi.mock('@/lib/services/token-manager', () => ({
  clearToken: mocks.clearToken, saveToken: mocks.saveToken,
  refreshTokenNow: mocks.refreshTokenNow, refreshProfileInfo: mocks.refreshProfileInfo,
}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
// Home's async child is exercised separately, without a live RSC renderer.
vi.mock('../src/components/quota-card', () => ({ QuotaCard: () => null }))

const props = {
  hasToken: true, refreshable: true, refreshDisabledReason: null, mock: false,
  metaAppReady: true, redirectUri: 'https://example.invalid/callback', initialMessage: null,
}

beforeEach(() => {
  mocks.settings.mockReturnValue(DEFAULT_SETTINGS)
  mocks.mock.mockReturnValue(false)
  mocks.pause.mockReset().mockReturnValue(null)
  mocks.blockedAt.mockReturnValue(null)
  mocks.schedule.mockReturnValue([])
  mocks.limit.mockReset()
})
afterEach(() => { cleanup(); vi.unstubAllEnvs() })

it('shows whether each automation is running, and today\'s progress on the home screen', () => {
  mocks.schedulerRunning.mockReturnValue(true)
  const header = render(<HeaderStatus />)
  expect(screen.getByText('게시글 자동화 켜짐')).toBeDefined()
  expect(screen.getByText('댓글 자동화 꺼짐')).toBeDefined()
  mocks.schedulerRunning.mockReturnValue(false)
  header.rerender(<HeaderStatus />)
  expect(screen.getByText('게시글 자동화 꺼짐')).toBeDefined()
  header.unmount()

  mocks.pause.mockReturnValue({ reason: 'rate_limit', message: 'Synthetic cooldown' })
  const home = render(<HomePage />)
  // 홈 맨 위는 진행 현황 — 오늘 목표와 올린 글 수
  expect(screen.getByText('오늘 목표').nextElementSibling?.textContent).toBe('3개')
  expect(screen.getByText('올림').nextElementSibling?.textContent).toBe('2')
  expect(screen.getByText('Synthetic cooldown')).toBeDefined()
  mocks.blockedAt.mockReturnValue('2026-01-15T01:00:00.000Z')
  mocks.pause.mockReturnValue({ reason: 'access', message: 'Access paused' })
  home.rerender(<HomePage />)
  expect(screen.getByText(/자동 요청을 중단했습니다/)).toBeDefined()
  expect(screen.queryByText(/답글이 모두.*실패/)).toBeNull()
})

it('hides OAuth once a token exists, and before the first token requires app credentials and a valid HTTPS redirect URI', () => {
  const connected = render(<TokenForm {...props} />)
  expect(screen.queryByText('Threads 계정으로 연결')).toBeNull()
  connected.unmount()
  const view = render(<TokenForm {...props} hasToken={false} />)
  expect(screen.getByRole('link', { name: 'Threads 계정으로 연결' }).getAttribute('href')).toBe('/api/token/start')
  for (const override of [
    { redirectUri: null }, { redirectUri: 'https://' }, { redirectUri: 'https://bad host/callback' },
    { redirectUri: 'http://example.invalid/callback' }, { metaAppReady: false },
  ]) {
    view.rerender(<TokenForm {...props} hasToken={false} {...override} />)
    const control = screen.getByText('Threads 계정으로 연결')
    expect(control.hasAttribute('href')).toBe(false)
    expect(control.getAttribute('aria-disabled')).toBe('true')
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('THREADS_REDIRECT_URI')).toBeDefined()
  }
})

it('disables token controls in mock mode and reports deletion as unchanged without calling services', async () => {
  mocks.mock.mockReturnValue(true)
  render(<TokenForm {...props} mock />)
  expect((screen.getByLabelText('토큰 교체') as HTMLInputElement).disabled).toBe(true)
  for (const button of screen.getAllByRole('button')) {
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
  }
  expect(screen.queryByRole('link')).toBeNull()
  await act(async () => { fireEvent.submit(screen.getByLabelText('토큰 교체').closest('form')!) })
  expect(await clearTokenAction()).toMatchObject({ ok: false, message: expect.stringContaining('삭제되지 않았습니다') })
  for (const service of [mocks.clearToken, mocks.saveToken, mocks.refreshTokenNow, mocks.refreshProfileInfo, mocks.revalidate]) {
    expect(service).not.toHaveBeenCalled()
  }
})

it('handles a failed token action without leaking details or retrying automatically', async () => {
  mocks.refreshProfileInfo.mockRejectedValueOnce(new Error('Synthetic private error detail'))
  render(<TokenForm {...props} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '계정 정보 새로고침' })) })
  expect(screen.getByText(/토큰 작업 응답을 확인하지 못했습니다/)).toBeDefined()
  expect(screen.queryByText(/Synthetic private error detail/)).toBeNull()
  expect(mocks.refreshProfileInfo).toHaveBeenCalledTimes(1)
})

it('shows status-specific disabled refresh guidance and names the existing account refresh control', () => {
  const day = 86_400_000
  const iso = (offset: number) => new Date(Date.now() + offset).toISOString()
  const settings = { ...DEFAULT_SETTINGS, threads_access_token: 'synthetic', token_expires_at: iso(day), token_obtained_at: iso(-2 * day) }
  const view = render(<TokenForm {...props} />)
  for (const [patch, reason] of [
    [{ token_expires_at: iso(0) }, '새로 발급'],
    [{ token_expires_at: '' }, '계정 정보 새로고침'],
    [{ token_obtained_at: '' }, '계정 정보 새로고침'],
    [{ token_obtained_at: iso(-day + 1) }, '24시간'],
  ] as const) {
    const status = tokenStatus({ ...settings, ...patch })
    expect(status.refreshable).toBe(false)
    expect(status.refreshDisabledReason).toContain(reason)
    view.rerender(<TokenForm {...props} refreshable={status.refreshable} refreshDisabledReason={status.refreshDisabledReason} />)
    const button = screen.getByRole('button', { name: '지금 갱신' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.title).toContain(reason)
  }
  expect(tokenStatus({ ...settings, token_expires_at: '' }).message).toContain('"계정 정보 새로고침"')
  const valid = tokenStatus(settings)
  expect(valid.refreshDisabledReason).toBeNull()
  view.rerender(<TokenForm {...props} refreshable={valid.refreshable} refreshDisabledReason={valid.refreshDisabledReason} />)
  expect((screen.getByRole('button', { name: '지금 갱신' }) as HTMLButtonElement).disabled).toBe(false)
})

it('preserves the quota pause guard and shows neutral or recorded failure reasons without extra API calls', async () => {
  const { QuotaCard } = await vi.importActual<typeof import('../src/components/quota-card')>('../src/components/quota-card')
  mocks.pause.mockReturnValue({ reason: 'rate_limit', message: 'Synthetic cooldown' })
  expect(await QuotaCard()).toBeNull()
  expect(mocks.limit).not.toHaveBeenCalled()

  mocks.pause.mockReturnValue(null)
  mocks.limit.mockRejectedValue(new Error('Malformed response'))
  const view = render(await QuotaCard())
  expect(screen.getByText(/쿼터를 조회하지 못했습니다/).textContent).not.toContain('토큰')
  expect(mocks.limit).toHaveBeenCalledTimes(1)

  mocks.pause.mockReturnValueOnce(null).mockReturnValue({ reason: 'transient', message: 'Synthetic pause' })
  view.rerender(await QuotaCard())
  expect(screen.getByText(/Synthetic pause/)).toBeDefined()
  expect(mocks.limit).toHaveBeenCalledTimes(2)
})
