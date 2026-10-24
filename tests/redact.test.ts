import { afterEach, describe, expect, it, vi } from 'vitest'
import { log, recentLogs, type ActivityLogRow } from '@/lib/activity-log'
import { sanitizeLogValue, sanitizeText } from '@/lib/redact'
import { db } from './setup'

afterEach(() => vi.unstubAllEnvs())

describe('redaction contracts', () => {
  it('masks query credentials, Bearer headers, and signed R2 parameters', () => {
    const secrets = ['access-value', 'input-value', 'client-value', '123456', 'state-value',
      'bearer-value', 'credential-value', 'signature-value', 'security-value']
    const input = 'HTTP 400 https://example.invalid/callback?access_token=access-value&input_token=input-value'
      + '&client_secret=client-value&code=123456&oauthstate=state-value&limit=10 '
      + 'Authorization: Bearer bearer-value '
      + 'https://bucket.example.invalid/photo.png?X-Amz-Credential=credential-value'
      + '&X-Amz-Signature=signature-value&X-Amz-Security-Token=security-value'
    const result = sanitizeText(input)
    for (const secret of secrets) expect(result).not.toContain(secret)
    expect(result).toContain('HTTP 400')
    expect(result).toContain('limit=10')
    expect(result).toContain('/photo.png?')
    expect(sanitizeText(result)).toBe(result)
  })

  it('masks encoded keys, values, whole URLs, and request-only candidates', () => {
    const candidate = 'candidate/with+space value='
    const url = 'https://example.invalid/?access_token=only-in-query&code=1234'
    for (const input of [url, encodeURIComponent(url), encodeURIComponent(encodeURIComponent(url))]) {
      expect(sanitizeText(input)).not.toContain('only-in-query')
      expect(sanitizeText(input)).not.toContain('1234')
    }
    expect(sanitizeText('?access%5Ftoken=encoded-key-secret')).not.toContain('encoded-key-secret')
    for (const input of [candidate, encodeURIComponent(candidate), encodeURIComponent(encodeURIComponent(candidate)),
      new URLSearchParams({ value: candidate }).toString()]) {
      const result = sanitizeText(input, [candidate])
      expect(result).toContain('[REDACTED]')
      expect(result).not.toContain('candidate')
    }
    expect(sanitizeText('public%20path?limit=10')).toBe('public%20path?limit=10')
    const mixed = `raw+candidate ${encodeURIComponent(url)}`
    expect(sanitizeText(mixed, ['raw+candidate'])).not.toMatch(/raw|candidate|only-in-query/)
  })

  it('reads synthetic secret env values at call time without masking ordinary env values', () => {
    vi.stubEnv('STAGE3_CLIENT_SECRET', 'synthetic/secret value+')
    vi.stubEnv('STAGE3_PASSWORD', 'abc')
    vi.stubEnv('STAGE3_PUBLIC_LABEL', 'public-label')
    const secret = process.env.STAGE3_CLIENT_SECRET!
    for (const value of [secret, encodeURIComponent(secret), encodeURIComponent(secret).toLowerCase()]) {
      expect(sanitizeText(value)).toBe('[REDACTED]')
    }
    expect(sanitizeText('abc public-label')).toBe('abc public-label')
    vi.stubEnv('STAGE3_CLIENT_SECRET', 'rotated-synthetic-secret')
    expect(sanitizeText('rotated-synthetic-secret')).toBe('[REDACTED]')
  })

  it('redacts nested camelCase keys but preserves numeric HTTP codes and error structure', () => {
    const cause = Object.assign(new Error('Authorization: Bearer cause-token'), { status: 401, code: 190 })
    const error = Object.assign(new TypeError('GET /?input_token=error-token', { cause }), {
      status: 400, code: 100, nested: { apiKey: 'key-value', clientSecret: 'secret-value', password: 'password-value' },
    })
    const result = sanitizeLogValue({ error, code: 429, oauth: { code: 'oauth-code' } })
    expect(result).toMatchObject({
      code: 429, oauth: { code: '[REDACTED]' },
      error: { name: 'TypeError', status: 400, code: 100, cause: { name: 'Error', status: 401, code: 190 } },
    })
    const serialized = JSON.stringify(result)
    for (const secret of ['cause-token', 'error-token', 'key-value', 'secret-value', 'password-value', 'oauth-code']) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).toContain('stack')
    expect(error.message).toContain('error-token')
    expect(sanitizeText('HTTP code: 400, {"code":190}')).toBe('HTTP code: 400, {"code":190}')
  })

  it.each([
    'api-key: synthetic-request-key',
    'Ocp-Apim-Subscription-Key: synthetic-request-key',
    'Authorization: Basic c3ludGhldGljOnJlcXVlc3Qta2V5',
    'Basic c3ludGhldGljOnJlcXVlc3Qta2V5',
    'Authorization: Digest username="synthetic-user", nonce="synthetic-nonce", response="synthetic-response"',
  ])('scrubs credentials inside nested JSON strings: %s', (credential) => {
    for (const input of [credential, JSON.stringify({ message: credential, code: 400 }),
      JSON.stringify({ message: JSON.stringify({ message: credential, code: 400 }), code: 401 })]) {
      const result = sanitizeText(input)
      expect(result).not.toMatch(/synthetic-request-key|c3ludGhldGljOnJlcXVlc3Qta2V5|synthetic-user|synthetic-nonce|synthetic-response/)
      expect(result).toContain('[REDACTED]')
      if (input.startsWith('{')) {
        expect(JSON.parse(result).code).toBe(JSON.parse(input).code)
        expect(result).toContain('400')
      }
      expect(sanitizeText(result)).toBe(result)
    }
  })

  it('treats the gateway subscription key variable as a secret in free text', () => {
    vi.stubEnv('FTLLAB_APIM_KEY', 'synthetic-gateway-key')
    expect(sanitizeText('request failed with synthetic-gateway-key')).toBe('request failed with [REDACTED]')
  })

  it('redacts complete quoted Authorization values and retains subsequent numeric codes', () => {
    const input = '{"Authorization":"Basic c3ludGhldGljOnJlcXVlc3Qta2V5","code":400}'
    expect(JSON.parse(sanitizeText(input))).toEqual({ Authorization: '[REDACTED]', code: 400 })
    expect(sanitizeText('Authorization: Digest username="synthetic-user", response="synthetic-response"\nHTTP code: 401'))
      .toBe('Authorization: [REDACTED]\nHTTP code: 401')
  })

  it('handles circular values and BigInt without calling unsafe conversions', () => {
    const toJSON = vi.fn(() => { throw new Error('raw-json-secret') })
    const toString = vi.fn(() => 'raw-string-secret')
    const input: Record<string, unknown> = { count: BigInt(12), toJSON, toString }
    input.self = input
    expect(sanitizeLogValue(input)).toMatchObject({ count: '12', self: '[Circular]' })
    expect(() => JSON.stringify(sanitizeLogValue(input))).not.toThrow()
    const hostile = Object.defineProperty({}, 'value', { enumerable: true, get() { throw new Error('getter-secret') } })
    expect(sanitizeLogValue(hostile)).toBe('[Unserializable]')
    expect(toJSON).not.toHaveBeenCalled()
    expect(toString).not.toHaveBeenCalled()
  })

  it('handles arrays, repeated references, error cycles, and explicit extra secrets', () => {
    const shared = { 'api-key': 'array-key', text: 'request-only-token' }
    const error = new Error('safe')
    error.cause = error
    const result = sanitizeLogValue([shared, shared, error], ['request-only-token'])
    expect(result).toMatchObject([
      { 'api-key': '[REDACTED]', text: '[REDACTED]' },
      { 'api-key': '[REDACTED]', text: '[REDACTED]' },
      { name: 'Error', cause: '[Circular]' },
    ])
  })
})

describe('real activity logger with memory DB', () => {
  it.each([
    '{"message":"api-key: synthetic-request-key"}',
    '{"message":"Authorization: Basic c3ludGhldGljOnJlcXVlc3Qta2V5"}',
    JSON.stringify({ message: 'Authorization: Digest username="synthetic-user", response="synthetic-response"' }),
  ])('redacts nested Error message and stack before console and DB: %s', (message) => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const error = Object.assign(new Error(message), { status: 400, code: 190 })
      const sanitized = sanitizeLogValue({ error }) as { error: { message: string; stack: string } }
      for (const value of [sanitized.error.message, sanitized.error.stack]) {
        expect(value).not.toMatch(/synthetic-request-key|c3ludGhldGljOnJlcXVlc3Qta2V5|synthetic-user|synthetic-response/)
        expect(value).toContain('[REDACTED]')
      }
      log('error', 'test', 'HTTP code: 400', { error })
      const row = db.prepare('SELECT * FROM activity_log').get() as ActivityLogRow
      for (const output of [JSON.stringify(consoleSpy.mock.calls), JSON.stringify(row)]) {
        expect(output).not.toMatch(/synthetic-request-key|c3ludGhldGljOnJlcXVlc3Qta2V5|synthetic-user|synthetic-response/)
      }
      expect(JSON.parse(row.detail_json!)).toMatchObject({ error: { ...sanitized.error, name: 'Error', status: 400, code: 190 } })
      expect(row.message).toBe('HTTP code: 400')
      expect(error.message).toBe(message)
    } finally { consoleSpy.mockRestore() }
  })

  it.each(['info', 'warn', 'error'] as const)('sanitizes before %s console and DB writes', (level) => {
    vi.stubEnv('STAGE3_API_KEY', 'synthetic-env-key')
    const method = level === 'info' ? 'log' : level
    const consoleSpy = vi.spyOn(console, method).mockImplementation(() => {})
    try {
      const error = Object.assign(new Error('GET /?access_token=nested-token'), {
        status: 400, code: 190, cause: new Error('Bearer cause-token'),
      })
      log(level, 'category synthetic-env-key', 'query /?code=oauth-code', {
        error, apiKey: 'nested-key', count: BigInt(99),
        url: 'https://r2.example.invalid/a.png?X-Amz-Signature=signed-secret&X-Amz-Credential=cred-secret',
      })
      const row = db.prepare('SELECT * FROM activity_log').get() as ActivityLogRow
      for (const output of [JSON.stringify(consoleSpy.mock.calls), JSON.stringify(row)]) {
        for (const secret of ['synthetic-env-key', 'nested-token', 'cause-token', 'oauth-code', 'nested-key', 'signed-secret', 'cred-secret']) {
          expect(output).not.toContain(secret)
        }
      }
      expect(consoleSpy).toHaveBeenCalledOnce()
      expect(JSON.parse(row.detail_json!)).toMatchObject({
        count: '99', error: { name: 'Error', code: 190, status: 400, cause: { name: 'Error' } },
      })
      expect(db.pragma('database_list')).toEqual([{ seq: 0, name: 'main', file: '' }])
    } finally { consoleSpy.mockRestore() }
  })

  it('suppresses DB failure details and does not throw', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const prepare = vi.spyOn(db, 'prepare').mockImplementation(() => {
      throw new Error('INSERT original-query-secret /?access_token=driver-secret')
    })
    try {
      expect(() => log('error', 'test', 'safe message')).not.toThrow()
      expect(consoleSpy).toHaveBeenLastCalledWith('[activity-log] DB write failed')
      expect(JSON.stringify(consoleSpy.mock.calls)).not.toMatch(/original-query-secret|driver-secret|INSERT/)
      consoleSpy.mockImplementation(() => { throw new Error('console sink failed') })
      expect(() => log('error', 'test', 'safe message')).not.toThrow()
    } finally {
      prepare.mockRestore()
      consoleSpy.mockRestore()
    }
  })

  it('sanitizes historical rows on read without rewriting stored logs', () => {
    const insert = db.prepare('INSERT INTO activity_log (level, category, message, detail_json) VALUES (?, ?, ?, ?)')
    insert.run('error', 'old', 'GET /?code=old-code', JSON.stringify({ password: 'old-password', code: 400 }))
    insert.run('info', 'old', 'safe', 'Bearer old-malformed-token')
    const before = db.prepare('SELECT * FROM activity_log ORDER BY id').all()
    expect(recentLogs(1, 'error')).toMatchObject([{
      message: 'GET /?code=[REDACTED]', detail_json: '{"password":"[REDACTED]","code":400}',
    }])
    const output = JSON.stringify(recentLogs())
    expect(output).not.toMatch(/old-code|old-password|old-malformed-token/)
    expect(db.prepare('SELECT * FROM activity_log ORDER BY id').all()).toEqual(before)
  })
})
