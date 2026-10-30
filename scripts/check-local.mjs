import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import nextEnv from '@next/env'
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3'

// Deliberately do not import app services: even reads can initialize/migrate the DB.
const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
if (args.some((arg) => arg !== '--remote')) throw new Error('Usage: node scripts/check-local.mjs [--remote]')
const remote = args.includes('--remote')
nextEnv.loadEnvConfig(root, true, { info() {}, error() { throw new Error('Could not load local configuration') } })

const db = new Database(path.join(root, 'data/app.db'), { readonly: true, fileMustExist: true })
db.pragma('query_only = ON')
const settings = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(({ key, value }) => {
  try { return [key, JSON.parse(value)] } catch { return [key, value] }
}))
const secrets = [settings.threads_access_token, ...Object.entries(process.env)
  .filter(([key]) => /TOKEN|SECRET|KEY|PASSWORD/.test(key)).map(([, value]) => value)]
  .filter((value) => typeof value === 'string' && value.length > 4)

function safeMessage(value) {
  let message = String(value ?? '')
  for (const secret of secrets) message = message.split(secret).join('[redacted]')
  return message.replace(/https?:\/\/\S+/g, '[url]').slice(0, 240)
}

function fingerprint() {
  return db.transaction(() => {
    const hash = createHash('sha256')
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    for (const { name } of tables) {
      const quoted = `"${name.replaceAll('"', '""')}"`
      hash.update(name).update(JSON.stringify(db.prepare(`SELECT * FROM ${quoted} ORDER BY rowid`).all()))
    }
    hash.update(JSON.stringify(db.pragma('user_version')))
    return hash.digest('hex')
  })()
}

async function mediaExists(filename) {
  if (!filename) return false
  const absolute = path.resolve(root, filename)
  if (!absolute.startsWith(path.join(root, 'media') + path.sep)) return false
  return stat(absolute).then((entry) => entry.isFile()).catch(() => false)
}

async function threadsCheck() {
  const results = []
  const token = settings.threads_access_token
  if (!token) return [{ check: 'profile', status: 'skipped', reason: 'No stored token' }]
  // Explicit endpoints only. No exchange/refresh endpoints (those are GET but mutate tokens).
  async function get(check, endpoint, fields) {
    if (!['me', 'debug_token'].includes(endpoint) && !/^\d+(?:\/threads_publishing_limit)?$/.test(endpoint)) {
      results.push({ check, status: 'failed', reason: 'Invalid stored ID or unsupported read endpoint; stopped' })
      return null
    }
    const url = new URL(`https://graph.threads.net/${endpoint === 'debug_token' ? endpoint : `v1.0/${endpoint}`}`)
    url.searchParams.set('access_token', token)
    if (endpoint === 'debug_token') url.searchParams.set('input_token', token)
    if (fields) url.searchParams.set('fields', fields)
    try {
      const response = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000) })
      const body = await response.json()
      if (!response.ok || body.error) {
        results.push({ check, status: 'failed', http: response.status,
          code: body.error?.code, type: safeMessage(body.error?.type), message: safeMessage(body.error?.message) })
        return null
      }
      results.push({ check, status: 'ok', http: response.status })
      return body
    } catch (error) {
      results.push({ check, status: 'failed', reason: safeMessage(error.name) })
      return null
    }
  }

  const profile = await get('profile', 'me', 'id,username')
  if (!profile) return results
  if (!profile.id || String(profile.id) !== String(settings.threads_user_id)) {
    results.push({ check: 'account_match', status: 'failed', reason: 'Profile missing or differs from stored account; stopped' })
    return results
  }
  results.push({ check: 'account_match', status: 'ok' })
  // Meta's fbsamples/threads_api /debug example uses this token for both parameters.
  // Threads does not support Facebook's /me/permissions edge.
  const debug = await get('token_details', 'debug_token')
  if (!debug) return results
  const details = debug.data
  const expiry = Number.isFinite(details?.expires_at) && details.expires_at > 0
    ? new Date(details.expires_at * 1000).toISOString() : null
  const requiredScopes = ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies', 'threads_manage_insights']
  results.at(-1).details = {
    valid: details?.is_valid ?? null, expiresAt: expiry,
    matchesStoredExpiry: expiry ? Date.parse(expiry) === Date.parse(settings.token_expires_at) : null,
    accountMatches: details?.user_id ? String(details.user_id) === String(profile.id) : null,
    appMatches: details?.app_id && process.env.META_APP_ID ? String(details.app_id) === process.env.META_APP_ID : null,
    scopes: details?.scopes ?? null,
    missingRequiredScopes: Array.isArray(details?.scopes) ? requiredScopes.filter((scope) => !details.scopes.includes(scope)) : null,
  }
  if (details?.is_valid !== true || results.at(-1).details.accountMatches !== true || results.at(-1).details.appMatches === false) {
    results.at(-1).status = 'failed'
    results.at(-1).reason = 'Token invalid, unverifiable or account/app mismatch; stopped'
    return results
  }
  if (!Array.isArray(details.scopes) || results.at(-1).details.missingRequiredScopes.length > 0) {
    results.at(-1).status = 'failed'
    results.at(-1).reason = 'Required scopes missing or unverifiable; stopped'
    return results
  }
  const limit = await get('publishing_limit', `${profile.id}/threads_publishing_limit`, 'quota_usage,config,reply_quota_usage,reply_config')
  if (!limit) return results
  const row = limit.data?.[0]
  results.at(-1).quota = { postsUsed: row?.quota_usage ?? null, postsTotal: row?.config?.quota_total ?? null,
    repliesUsed: row?.reply_quota_usage ?? null, repliesTotal: row?.reply_config?.quota_total ?? null }
  if (!Object.values(results.at(-1).quota).every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    results.at(-1).status = 'failed'
    results.at(-1).reason = 'Quota response incomplete; no default usage assumed'
    return results
  }
  const published = db.prepare("SELECT threads_media_id FROM posts WHERE status='published' AND threads_media_id IS NOT NULL ORDER BY published_at DESC LIMIT 1").get()
  if (published) await get('last_published_post', published.threads_media_id, 'id')
  return results
}

async function r2Check() {
  const names = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']
  if (process.env.MEDIA_HOST === 'tunnel') return { status: 'skipped', reason: 'Tunnel configured; R2 not selected' }
  if (!names.every((name) => process.env[name])) return { status: 'skipped', reason: 'R2 configuration incomplete' }
  const client = new S3Client({ region: 'auto', maxAttempts: 1,
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY } })
  try {
    const response = await client.send(new HeadBucketCommand({ Bucket: process.env.R2_BUCKET }), { abortSignal: AbortSignal.timeout(15_000) })
    return { status: 'ok', http: response.$metadata.httpStatusCode,
      scope: 'Bucket HEAD only; upload, signed object retrieval and lifecycle not tested' }
  } catch (error) {
    return { status: 'failed', http: error.$metadata?.httpStatusCode, reason: safeMessage(error.name),
      scope: 'HEAD failure alone does not determine object read/write permissions' }
  } finally {
    client.destroy()
  }
}

const before = fingerprint()
try {
  const approved = db.prepare("SELECT id, media_type, scheduled_at, created_at, attempt_count, threads_container_id IS NOT NULL AS has_container FROM posts WHERE status='approved' ORDER BY COALESCE(scheduled_at,created_at)").all()
  const pending = db.prepare("SELECT id, media_type, scheduled_at, created_at FROM posts WHERE status='pending' ORDER BY created_at").all()
  for (const post of [...approved, ...pending]) {
    const attachments = db.prepare('SELECT kind, local_path, generated_path FROM post_media WHERE post_id=? ORDER BY position').all(post.id)
    post.attachments = await Promise.all(attachments.map(async (attachment) => ({ kind: attachment.kind,
      originalExists: await mediaExists(attachment.local_path), variantExists: await mediaExists(attachment.generated_path) })))
  }
  const configured = (names) => names.every((name) => Boolean(process.env[name]))
  const report = {
    checkedAt: new Date().toISOString(),
    mode: remote ? 'read-only local and remote checks' : 'read-only local checks; no remote requests',
    configOnDisk: {
      claudeBackend: process.env.AWS_BEARER_TOKEN_BEDROCK ? 'bedrock' : process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'none',
      claudeModel: process.env.CLAUDE_MODEL || '(default)', claudeFastModel: process.env.CLAUDE_FAST_MODEL || '(default)',
      azureConfigured: configured(['AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_KEY']),
      azureDeployment: process.env.AZURE_OPENAI_DEPLOYMENT || '(default)',
      ftllabConfigured: configured(['FTLLAB_APIM_BASE_URL', 'FTLLAB_APIM_KEY']),
      metaAppConfigured: configured(['META_APP_ID', 'META_APP_SECRET']),
      r2Configured: configured(['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']),
    },
    database: { quickCheck: db.pragma('quick_check'), schemaVersion: db.pragma('user_version', { simple: true }),
      autoPublish: settings.auto_publish, tokenPresent: Boolean(settings.threads_access_token),
      // 운영 스위치는 설정 화면에서 바꾸는 DB 값이다. 없으면 기본값(꺼짐·실제·r2·ftllab)
      schedulerEnabled: settings.scheduler_enabled ?? false, threadsMock: settings.threads_mock ?? false,
      mediaHost: settings.media_host ?? 'r2', imageProvider: settings.image_provider ?? 'ftllab',
      imageDeployments: settings.image_deployments ?? '(default)',
      storedTokenExpiry: settings.token_expires_at, recordedApiBlockedAt: settings.api_blocked_at,
      lastPlannedDate: settings.last_planned_date,
      latestBoot: db.prepare("SELECT at,message FROM activity_log WHERE category='boot' ORDER BY id DESC LIMIT 2").all(),
      postCounts: db.prepare('SELECT type,status,count(*) count FROM posts GROUP BY type,status').all(), approved, pending,
    },
  }
  report.database.integrityOk = report.database.quickCheck.length === 1 && report.database.quickCheck[0].quick_check === 'ok'
  if (remote) {
    if (report.database.integrityOk) {
      report.threads = await threadsCheck()
      report.r2 = await r2Check()
    } else {
      report.threads = [{ status: 'skipped', reason: 'Database integrity check failed' }]
      report.r2 = { status: 'skipped', reason: 'Database integrity check failed' }
    }
  }
  report.database.unchangedDuringCheck = before === fingerprint()
  console.log(JSON.stringify(report, null, 2))
  if (!report.database.integrityOk || !report.database.unchangedDuringCheck || report.threads?.some((check) => check.status === 'failed') || report.r2?.status === 'failed') process.exitCode = 1
} finally {
  db.close()
}
