import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/lib/default-settings'
import { tokenStatus } from '../src/lib/services/token-status'

const DAY = 86_400_000

function status(remaining: number, age = 2 * DAY) {
  return tokenStatus({
    ...DEFAULT_SETTINGS, threads_access_token: 'synthetic',
    token_expires_at: new Date(Date.now() + remaining).toISOString(),
    token_obtained_at: new Date(Date.now() - age).toISOString(),
  })
}

describe('token status boundaries', () => {
  it.each([30 * DAY, 7 * DAY, 2 * DAY, DAY, DAY - 1, 3_600_000, 1])('keeps a token with %i ms remaining usable', (remaining) => {
    expect(status(remaining)).toMatchObject({ expired: false, refreshable: true })
    if (remaining < DAY) {
      expect(status(remaining).headerLabel).toContain('시간')
      expect(status(remaining).headerLabel).not.toContain('만료됨')
    }
  })

  it.each([0, -1, -DAY])('expires at the exact expiry, remaining %i', (remaining) => {
    expect(status(remaining)).toMatchObject({ expired: true, refreshable: false })
  })

  it.each([DAY - 1, DAY, DAY + 1])('enforces exact 24-hour age: %i', (age) => {
    expect(status(2 * DAY, age).refreshable).toBe(age >= DAY)
  })

  it('does not guess unknown or invalid dates', () => {
    for (const value of ['', 'invalid']) {
      expect(tokenStatus({ ...DEFAULT_SETTINGS, threads_access_token: 'synthetic', token_expires_at: value }))
        .toMatchObject({ expired: false, refreshable: false, daysLeft: null })
      expect(tokenStatus({ ...DEFAULT_SETTINGS, threads_access_token: 'synthetic',
        token_expires_at: new Date(Date.now() + DAY).toISOString(), token_obtained_at: value }))
        .toMatchObject({ expired: false, refreshable: false })
    }
    expect(status(DAY, -DAY).refreshable).toBe(false)
    expect(tokenStatus(DEFAULT_SETTINGS)).toMatchObject({ expired: false, hasToken: false, refreshable: false })
  })
})
