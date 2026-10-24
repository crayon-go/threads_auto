const REDACTED = '[REDACTED]'

function secretKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return /token|password|passwd|secret|apikey|apimkey|subscriptionkey|accesskey|privatekey|authorization|credential|signature/.test(normalized)
    || /^(code|state|oauthstate)$/.test(normalized)
    || /^(xamz|xgoog)/.test(normalized)
}

function textSanitizer(extraSecrets: string[]) {
  // Read at call time so rotated credentials and request-local candidates are covered.
  const secrets = [...new Set([
    ...Object.entries(process.env)
      .filter(([key, value]) => secretKey(key) && value && value.trim().length >= 4)
      .map(([, value]) => value!),
    ...extraSecrets.filter((value) => value.length > 0),
  ])].sort((a, b) => b.length - a.length)

  const scrub = (text: string, depth = 0): string => {
    if (depth >= 30) return REDACTED
    for (const secret of secrets) text = text.split(secret).join(REDACTED)
    text = text.replace(/\b(Bearer|Basic)[ \t]+[^\s,;"'<>\\]+/gi, (_, scheme: string) => `${scheme} ${REDACTED}`)
    // Query codes are credentials, even when numeric; object HTTP codes are not.
    text = text.replace(/([?&])([^\s=&#"'<>]+)=([^\s&#"'<>]*)/g,
      (match, separator: string, key: string) => secretKey(key) ? `${separator}${key}=${REDACTED}` : match)
    return text.replace(/(["']?)([\w.-]+)\1(\s*[:=]\s*)(\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)[ \t]+\[REDACTED\]|Digest[ \t]+[^\r\n]+|[^\s,;&?#}{\[\]"']+)/gi,
      (match, quote: string, key: string, separator: string, value: string) => {
        const valueQuote = /^["']/.test(value) ? value[0] : ''
        const prefix = `${quote}${key}${quote}${separator}`
        if (secretKey(key) && !(key.toLowerCase() === 'code' && /^\d+$/.test(value))) {
          return `${prefix}${valueQuote}${REDACTED}${valueQuote}`
        }
        // Harmless outer fields can contain credential text or escaped JSON strings.
        if (valueQuote === '"') {
          try {
            const decoded: string = JSON.parse(value)
            const sanitized = scrub(decoded, depth + 1)
            return sanitized === decoded ? match : prefix + JSON.stringify(sanitized)
          } catch { /* Malformed quoted text still goes through the scrubber below. */ }
        }
        const inner = valueQuote ? value.slice(1, -1) : value
        return `${prefix}${valueQuote}${scrub(inner, depth + 1)}${valueQuote}`
      })
  }

  return (value: string): string => {
    let result = scrub(value)
    let decoded = result
    // Inspect percent/form-encoded text too, including an encoded URL inside an error.
    // Keep the original encoding unless decoding exposes something needing redaction.
    for (let i = 0; i < 3; i++) {
      const next = decoded.replace(/\+/g, ' ').replace(/(?:%[\da-f]{2})+/gi, (part) => {
        try { return decodeURIComponent(part) } catch { return part }
      })
      if (next === decoded) break
      decoded = next
      const sanitized = scrub(decoded)
      if (sanitized !== decoded) result = sanitized
      decoded = sanitized
    }
    return result
  }
}

export function sanitizeText(value: string, extraSecrets: string[] = []): string {
  return textSanitizer(extraSecrets)(value)
}

export function sanitizeLogValue(value: unknown, extraSecrets: string[] = []): unknown {
  const text = textSanitizer(extraSecrets)
  const ancestors = new WeakSet<object>()
  function visit(input: unknown, depth: number): unknown {
    if (typeof input === 'string') return text(input)
    if (typeof input === 'bigint') return text(input.toString())
    if (input === null || typeof input === 'boolean' || typeof input === 'number') return input
    if (input === undefined) return null
    if (typeof input !== 'object') return '[Unsupported]'
    if (ancestors.has(input)) return '[Circular]'
    if (depth >= 30) return '[Truncated]'
    ancestors.add(input)
    try {
      if (Array.isArray(input)) return Array.from(input, (item) => visit(item, depth + 1))
      const result: Record<string, unknown> = Object.create(null)
      const keys = Object.keys(input)
      if (input instanceof Error) keys.push('name', 'message', 'stack', 'cause', 'status')
      for (const key of new Set(keys)) {
        const item = (input as Record<string, unknown>)[key]
        result[text(key)] = secretKey(key) && !(key.toLowerCase() === 'code' && typeof item === 'number')
          ? REDACTED : visit(item, depth + 1)
      }
      return result
    } catch {
      // Never stringify the raw object, invoke toJSON, or expose a thrown getter's error.
      return '[Unserializable]'
    } finally {
      ancestors.delete(input)
    }
  }
  return visit(value, 0)
}
