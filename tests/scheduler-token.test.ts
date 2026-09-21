import { expect, it, vi } from 'vitest'
import { refreshTokenIfNeeded } from '@/lib/scheduler/jobs'
import { recordApiPause } from '@/lib/api-block'
import { getSettings, setSettings, publicSettings } from '@/lib/settings'
import { REQUIRED_SCOPES } from '../src/lib/clients/threads'

vi.mock('@/lib/clients/threads', async () => import('../src/lib/clients/threads'))
vi.mock('@/lib/services/token-manager', async () => import('../src/lib/services/token-manager'))

it('resumes a candidate despite old-token auth failure, but only after rate cooldown', async () => {
  const originalFetch = globalThis.fetch
  const fetch = vi.fn(async (url: string | URL | Request) => {
    const request = new URL(String(url))
    expect(request.searchParams.get('access_token')).toBe('synthetic-candidate')
    if (request.pathname === '/v1.0/me') return Response.json({ id: 'user-1', username: 'synthetic' })
    expect(request.pathname).toBe('/debug_token')
    return Response.json({ data: { is_valid: true, user_id: 'user-1', scopes: REQUIRED_SCOPES,
      issued_at: Date.parse('2026-01-10T12:00:00Z') / 1000,
      expires_at: Date.parse('2026-03-16T12:00:00Z') / 1000 } })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    setSettings({ threads_user_id: 'user-1', token_expires_at: '2026-01-14T12:00:00Z',
      token_refresh_candidate: JSON.stringify({ token: 'synthetic-candidate', account: 'user-1', credentialRevision: 0 }) })
    expect(publicSettings()).not.toHaveProperty('token_refresh_candidate')
    recordApiPause({ token: 'synthetic-test-token', revision: 0 }, 'profile', 'auth')
    recordApiPause({ token: 'synthetic-test-token', revision: 0 }, 'profile', 'rate_limit', 60_000)
    await refreshTokenIfNeeded()
    expect(fetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    await refreshTokenIfNeeded()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(getSettings()).toMatchObject({ threads_access_token: 'synthetic-candidate',
      token_refresh_candidate: '', api_pause_state: '', token_credential_revision: 1 })
  } finally {
    vi.stubGlobal('fetch', originalFetch)
  }
})
