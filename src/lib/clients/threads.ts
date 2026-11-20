/**
 * Threads Graph API 클라이언트.
 *
 * 설계 원칙
 * - 토큰은 .env 가 아니라 DB(settings)에서 읽는다. 자동 갱신이 파일을 고치지 않아도 되게 하기 위함.
 * - 모의 모드(DB 설정 threads_mock, 화면에는 없음)면 네트워크를 타지 않고 가짜 응답을 만든다 (토큰 없이 개발).
 * - 모든 호출은 activity_log 에 남는다. 실패 원인을 나중에 추적할 수 있어야 한다.
 * - 응답 파싱은 각 서비스가 아니라 여기서 끝낸다. 서비스는 타입이 붙은 객체만 받는다.
 */
import { isMockMode } from '@/lib/env'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { recordApiPause, requestPause, type ApiCredential, type ApiPause, type ApiScope } from '@/lib/api-block'
import { getSettings } from '@/lib/settings'
import { nowIso, toIso } from '@/lib/time'
import { sanitizeText } from '@/lib/redact'

const GRAPH = 'https://graph.threads.net'
const VERSION = 'v1.0'
const REQUEST_TIMEOUT_MS = 30_000

/* ── 에러 ─────────────────────────────────────────────────── */

export class ThreadsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number,
    readonly type?: string,
    readonly fbtraceId?: string,
    readonly requestSent = true,
  ) {
    super(message)
    this.name = 'ThreadsApiError'
  }

  /** 토큰이 죽었거나 권한이 없는 경우 — 재시도해도 의미 없다. */
  get isAuthError(): boolean {
    return this.status === 401 || this.code === 190 || this.code === 102
  }

  /** 쿼터 초과 — 다음 주기에 다시 시도해야 한다. */
  get isRateLimited(): boolean {
    return this.status === 429 || this.code === 4 || this.code === 17 || this.code === 32
  }

  /** 권한 미승인 (심사 필요한 scope 등). */
  get isPermissionError(): boolean {
    return this.status === 403 || this.code === 10 || (this.code !== undefined && this.code >= 200 && this.code <= 299)
  }

  /**
   * 계정·앱 단위 차단. `API access blocked.` + code 200 + `access_denied`.
   *
   * **토큰 문제와 구분해야 하는 이유**: 이 상태에서는 `/me` 와 `refresh_access_token` 까지
   * 전부 같은 에러를 준다. 즉 토큰을 다시 발급받을 수도 없고, 코드로 우회할 방법도 없다.
   * Meta 개발자 계정·앱 쪽에서 차단이 풀려야 한다. 그래서 재시도 대상이 아니고,
   * 화면에는 "무엇을 해야 하는지" 를 안내해야 한다.
   *
   * 판정에 메시지 문자열을 쓰는 이유: code 200 은 문서상 "권한 미승인" 범위와 겹치는데
   * (심사 안 받은 scope 도 200 대), 그쪽은 해당 기능만 막히고 이쪽은 계정 전체가 막힌다.
   * 두 상황의 대처가 완전히 다르므로 Meta 가 주는 문자열까지 같이 본다.
   */
  get isAccessBlocked(): boolean {
    return this.code === 200 && /API access blocked/i.test(this.message)
  }
}

export class ThreadsRequestPausedError extends ThreadsApiError {
  constructor(readonly pause: ApiPause) {
    super(pause.message, pause.reason === 'rate_limit' ? 429 : pause.reason === 'auth' ? 401 : 403,
      pause.reason === 'access' ? 200 : undefined, undefined, undefined, undefined, false)
    this.name = 'ThreadsRequestPausedError'
  }
  get isAccessBlocked(): boolean { return this.pause.reason === 'access' }
  get isPermissionError(): boolean { return this.pause.reason === 'permission' }
}

/**
 * 남의 댓글에 답글 컨테이너를 만들다 code 10 을 받은 경우. 토큰·권한·한도 조회가 다 정상인데도
 * 그 댓글 하나에만 답할 수 없는 일이 있다(2026-11-19). 계정 권한 문제가 아니므로 게시 전체를
 * 멈추지 않고, 그 답글만 실패로 둔다.
 */
export class ReplyTargetDeniedError extends ThreadsApiError {
  get isPermissionError(): boolean { return false }
}

/* ── 저수준 요청 ───────────────────────────────────────────── */

type QueryValue = string | number | boolean | undefined | null

function buildUrl(path: string, query: Record<string, QueryValue>): string {
  // path 가 절대 URL(oauth 엔드포인트 등)이면 그대로 쓴다
  const base = /^https?:\/\//i.test(path) ? path : `${GRAPH}/${VERSION}/${path.replace(/^\//, '')}`
  const url = new URL(base)
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    url.searchParams.set(k, String(v))
  }
  return url.toString()
}

/** 로그와 예외 메시지에서 토큰을 지운다. 로그 파일에 시크릿이 남지 않게. */
const redact = (s: string, secrets: string[] = []) => sanitizeText(s, secrets)

type MetaErrorBody = {
  error?: {
    message?: string
    type?: string
    code?: number
    error_subcode?: number
    fbtrace_id?: string
  }
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  query: Record<string, QueryValue>,
  opts: { label: string; body?: Record<string, QueryValue>; probe?: boolean; expectedCredential?: ApiCredential;
    assertCurrent?: () => void; replyTarget?: boolean } = { label: path },
): Promise<T> {
  const url = buildUrl(path, method === 'GET' ? query : {})
  if (new URL(url).origin !== GRAPH) throw new ThreadsApiError('Threads API 주소가 올바르지 않습니다.', 400, undefined, undefined, undefined, undefined, false)
  const settings = getSettings()
  const token = String(query.access_token ?? opts.body?.access_token ?? new URL(url).searchParams.get('access_token') ?? '')
  const credential: ApiCredential = { token, revision: settings.token_credential_revision }
  const secrets = [token, ...Object.entries({ ...query, ...opts.body })
    .filter(([key, value]) => /token|secret|code/i.test(key) && typeof value === 'string')
    .map(([, value]) => String(value))].filter(Boolean)
  const scope: ApiScope = /Insights/.test(opts.label) ? 'insights'
    : /Conversation|manageReply/.test(opts.label) ? 'replies'
      : /Container|PublishingLimit/.test(opts.label) ? 'publish'
        : /Profile|Token/.test(opts.label) ? 'profile' : 'read'
  const init: RequestInit = { method, redirect: 'error', headers: { Accept: 'application/json' } }
  if (method === 'POST') {
    // Graph API 는 POST 도 form-urlencoded 를 받는다. 토큰이 URL 에 남지 않는 이점도 있다.
    const form = new URLSearchParams()
    for (const [k, v] of Object.entries({ ...query, ...opts.body })) {
      if (v === undefined || v === null || v === '') continue
      form.set(k, String(v))
    }
    init.body = form
    init.headers = { ...init.headers, 'Content-Type': 'application/x-www-form-urlencoded' }
  }

  // These GET endpoints mutate tokens. Never retry them or any POST automatically.
  const safeRead = method === 'GET' && !/\/(?:refresh_access_token|access_token)$/.test(new URL(url).pathname)
  for (let attempt = 0; ; attempt++) {
    opts.assertCurrent?.()
    if (opts.expectedCredential) {
      const current = getSettings()
      if (token !== opts.expectedCredential.token || current.threads_access_token !== token ||
          current.token_credential_revision !== opts.expectedCredential.revision) {
        throw new ThreadsRequestPausedError({ reason: 'auth', until: null, message: '조회 중 계정 연결이 변경돼 요청을 중단했습니다.' })
      }
    }
    const pause = requestPause(credential, scope, opts.probe)
    if (pause) throw new ThreadsRequestPausedError(pause)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let retryMs = 500
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new ThreadsApiError(`Threads API 응답이 ${REQUEST_TIMEOUT_MS / 1000}초 안에 완료되지 않았습니다 (${opts.label}).`, 0))
        }, REQUEST_TIMEOUT_MS)
      })
      const { res, raw } = await Promise.race([
        (async () => {
          opts.assertCurrent?.()
          const res = await fetch(url, { ...init, signal: controller.signal })
          opts.assertCurrent?.()
          const raw = await res.text()
          opts.assertCurrent?.()
          return { res, raw }
        })(), deadline,
      ])
      opts.assertCurrent?.()
      const retryAfter = res.headers.get('retry-after')
      const seconds = retryAfter !== null && /^\d+(?:\.\d+)?$/.test(retryAfter.trim()) ? Number(retryAfter) : NaN
      const retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN
      if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) retryMs = Math.max(retryMs, retryAfterMs)
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch {
        if (res.ok) throw new ThreadsApiError('Threads API 응답 형식이 올바르지 않습니다.', 0)
        parsed = {}
      }
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as MetaErrorBody : null
      if (!res.ok || body?.error) {
        const err = body?.error ?? {}
        const ErrorClass = opts.replyTarget && err.code === 10 && res.status !== 403 ? ReplyTargetDeniedError : ThreadsApiError
        const apiError = new ErrorClass(redact(err.message || `HTTP ${res.status}`, secrets), res.status,
          err.code, err.error_subcode, err.type, err.fbtrace_id)
        try {
          if (apiError.isRateLimited) recordApiPause(credential, scope, 'rate_limit', Math.max(1000, Number.isFinite(retryAfterMs) ? retryAfterMs : 300_000))
          else if (apiError.isAccessBlocked) recordApiPause(credential, scope, 'access')
          else if (apiError.isAuthError) recordApiPause(credential, scope, 'auth')
          else if (apiError.isPermissionError) recordApiPause(credential, scope, 'permission')
        } catch { logWarn('threads', 'API 중단 상태를 저장하지 못했습니다') }
        throw apiError
      }
      if (!body) throw new ThreadsApiError('Threads API 응답 형식이 올바르지 않습니다.', 0)
      try { logRateLimit(res, opts.label, credential, scope) } catch { /* Observation must not change the API outcome. */ }
      return parsed as T
    } catch (e) {
      // Insights scope changes are local cancellations, never observations about the new account.
      controller.abort()
      opts.assertCurrent?.()
      const error = e instanceof ThreadsApiError ? e
        : new ThreadsApiError(`Threads API 연결 또는 응답 수신 실패 (${opts.label}).`, 0)
      const transient = (error.status === 0 || error.status >= 500) && error.code !== 100 &&
        !error.isRateLimited && !error.isAuthError && !error.isAccessBlocked && !error.isPermissionError
      if (safeRead && transient && attempt === 0 && retryMs <= 2000) {
        if (timer) clearTimeout(timer)
        await new Promise((resolve) => setTimeout(resolve, retryMs))
        opts.assertCurrent?.()
        continue
      }
      if (transient) {
        try { recordApiPause(credential, scope, 'transient', Math.max(30_000, retryMs)) } catch { /* Best effort. */ }
      }
      logError('threads', `${opts.label} 실패: ${redact(error.message, secrets)}`, {
        status: error.status, code: error.code, url: redact(url, secrets),
      })
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/**
 * Meta 는 사용량을 응답 헤더로 알려준다. 한도에 가까워지면 경고로 남긴다.
 * 헤더가 없는 엔드포인트도 있어서 없으면 조용히 지나간다.
 */
function logRateLimit(res: Response, label: string, credential: ApiCredential, scope: ApiScope) {
  const raw = res.headers.get('x-app-usage') || res.headers.get('X-App-Usage')
  if (!raw) return
  try {
    const usage = JSON.parse(raw) as Record<string, number>
    const peak = Math.max(...Object.values(usage).filter((n) => typeof n === 'number'))
    if (peak >= 80) {
      logWarn('threads', `API 사용량 ${peak}% (${label}) — 한도에 근접했습니다`, usage)
    }
    if (peak >= 95) recordApiPause(credential, scope, 'rate_limit', 60_000)
  } catch {
    // 헤더 포맷이 바뀌었을 뿐이므로 무시
  }
}

/* ── 토큰 ─────────────────────────────────────────────────── */

/** DB 에 저장된 토큰. 없으면 던진다 (모의 모드는 호출 전에 걸러진다). */
function accessToken(): string {
  const t = getSettings().threads_access_token
  if (!t) {
    throw new ThreadsApiError(
      'Threads 액세스 토큰이 없습니다. 설정 화면에서 등록하세요. (docs/SETUP_META.md)',
      401,
    )
  }
  return t
}

function userId(): string {
  const id = getSettings().threads_user_id
  if (!id) {
    throw new ThreadsApiError(
      'Threads 사용자 ID를 모릅니다. 설정 화면에서 토큰을 다시 저장하면 채워집니다.',
      401,
    )
  }
  return id
}

/* ── 계정 ─────────────────────────────────────────────────── */

export type ThreadsProfile = {
  id: string
  username?: string
  name?: string
  threads_profile_picture_url?: string
  threads_biography?: string
}

const PROFILE_FIELDS = 'id,username,name,threads_profile_picture_url,threads_biography'

/**
 * 토큰이 유효한지 확인하면서 계정 정보를 가져온다.
 * 토큰 저장 시 검증용이라 토큰을 인자로 받는다 (아직 DB 에 없을 수 있으므로).
 */
export async function getProfile(token?: string): Promise<ThreadsProfile> {
  if (isMockMode()) {
    return { id: 'mock-user-1', username: 'mock_account', name: '모의 계정' }
  }
  return request<ThreadsProfile>('GET', 'me', {
    fields: PROFILE_FIELDS,
    access_token: token ?? accessToken(),
  }, { label: 'getProfile', probe: token !== undefined })
}

export async function debugToken(token?: string): Promise<{
  isValid: boolean; userId: string; expiresAt: string | null; issuedAt: string | null; scopes: string[]
}> {
  const selected = token ?? accessToken()
  const res = await request<{ data?: { is_valid?: boolean; user_id?: string; expires_at?: number; issued_at?: number; scopes?: string[] } }>(
    'GET', `${GRAPH}/debug_token`, { input_token: selected, access_token: selected },
    { label: 'debugToken', probe: token !== undefined },
  )
  const data = res.data
  const date = (seconds: unknown) => typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds < 8.64e12
    ? toIso(new Date(seconds * 1000)) : null
  return { isValid: data?.is_valid === true, userId: typeof data?.user_id === 'string' ? data.user_id : '',
    expiresAt: date(data?.expires_at), issuedAt: date(data?.issued_at),
    scopes: Array.isArray(data?.scopes) ? data.scopes.filter((scope): scope is string => typeof scope === 'string') : [] }
}

/* ── 게시 ─────────────────────────────────────────────────── */

export type MediaType = 'TEXT' | 'IMAGE' | 'VIDEO' | 'CAROUSEL'

export type CreateContainerInput = {
  media_type: MediaType
  text?: string
  image_url?: string
  video_url?: string
  /** 캐러셀 자식 아이템 표시 */
  is_carousel_item?: boolean
  /** 캐러셀 부모: 자식 컨테이너 ID 2~20개 */
  children?: string[]
  /** 답글/이어쓰기 대상 (게시물 ID 또는 답글 ID) */
  reply_to_id?: string
  reply_control?: 'everyone' | 'accounts_you_follow' | 'mentioned_only' | 'parent_post_author_only' | 'followers_only'
  /** 1~50자, '.'/'&' 불가. 도달 확대용 */
  topic_tag?: string
  /** TEXT 에서만 사용 가능 */
  link_attachment?: string
  alt_text?: string
}

let mockSeq = 0
function mockId(prefix: string): string {
  mockSeq += 1
  return `${prefix}_${Date.now().toString(36)}_${mockSeq}`
}

/** 1단계: 컨테이너 생성. 반환된 ID 는 24시간 안에 publish 해야 한다. */
export async function createContainer(input: CreateContainerInput, opts: { replyTarget?: boolean } = {}): Promise<string> {
  if (isMockMode()) {
    const id = mockId('container')
    logInfo('threads', `[모의] 컨테이너 생성 ${input.media_type}`, { id, text: input.text?.slice(0, 60) })
    return id
  }

  const body: Record<string, QueryValue> = {
    media_type: input.media_type,
    text: input.text,
    image_url: input.image_url,
    video_url: input.video_url,
    is_carousel_item: input.is_carousel_item ? 'true' : undefined,
    children: input.children?.length ? input.children.join(',') : undefined,
    reply_to_id: input.reply_to_id,
    reply_control: input.reply_control,
    topic_tag: input.topic_tag,
    link_attachment: input.media_type === 'TEXT' ? input.link_attachment : undefined,
    alt_text: input.alt_text,
    access_token: accessToken(),
  }

  const res = await request<{ id: string }>('POST', `${userId()}/threads`, {}, {
    label: 'createContainer',
    body,
    replyTarget: opts.replyTarget && Boolean(input.reply_to_id),
  })
  if (typeof res.id !== 'string' || !res.id.trim()) throw new ThreadsApiError('컨테이너 응답에 유효한 ID가 없습니다.', 0)
  logInfo('threads', `컨테이너 생성 ${input.media_type}`, { id: res.id })
  return res.id
}

/** 2단계: 게시. 문서 권고대로 컨테이너 생성 후 평균 30초 대기한 다음 호출한다. */
export async function publishContainer(creationId: string): Promise<string> {
  if (isMockMode()) {
    const id = mockId('media')
    logInfo('threads', `[모의] 게시 완료`, { creationId, mediaId: id })
    return id
  }
  const res = await request<{ id: string }>('POST', `${userId()}/threads_publish`, {}, {
    label: 'publishContainer',
    body: { creation_id: creationId, access_token: accessToken() },
  })
  if (typeof res.id !== 'string' || !res.id.trim()) throw new ThreadsApiError('게시 응답에 유효한 ID가 없습니다. 실제 게시 여부를 확인해야 합니다.', 0)
  logInfo('threads', '게시 완료', { creationId, mediaId: res.id })
  return res.id
}

export type ContainerStatus = {
  status: 'IN_PROGRESS' | 'FINISHED' | 'ERROR' | 'EXPIRED' | 'PUBLISHED'
  error_message?: string
}

/** 컨테이너 처리 상태. 문서 권고 폴링 주기는 1분에 1회, 최대 5분. */
export async function getContainerStatus(containerId: string): Promise<ContainerStatus> {
  if (isMockMode()) return { status: 'FINISHED' }
  return request<ContainerStatus>('GET', containerId, {
    fields: 'status,error_message',
    access_token: accessToken(),
  }, { label: 'getContainerStatus' })
}

/* ── 게시물 조회 ──────────────────────────────────────────── */

export type ThreadsPost = {
  id: string
  media_type?: string
  text?: string
  permalink?: string
  timestamp?: string
  shortcode?: string
  is_quote_post?: boolean
  topic_tag?: string
}

const POST_FIELDS = 'id,media_type,media_url,permalink,text,timestamp,shortcode,topic_tag'

export async function getPost(mediaId: string): Promise<ThreadsPost> {
  if (isMockMode()) {
    return { id: mediaId, text: '모의 게시물', permalink: `https://www.threads.net/@mock/post/${mediaId}` }
  }
  return request<ThreadsPost>('GET', mediaId, {
    fields: POST_FIELDS,
    access_token: accessToken(),
  }, { label: 'getPost' })
}

export type PublicationCredential = ApiCredential & { userId: string }
export type PublicationEvidence = {
  id: string
  ownerId: string
  text: string
  mediaType: MediaType
  timestamp: string
  permalink: string
  replyToId: string | null
}

/** Metadata proof only; attachments must be confirmed by the operator. No mock success.
 * Fields: fbsamples/threads_api Postman collection at 854fc140a37e20f6a7086cf3ee0065f99d41f646.
 */
export async function getPublicationEvidence(
  identifier: string, credential: PublicationCredential, isReply: boolean,
): Promise<PublicationEvidence> {
  const invalid = () => new Error('게시 증거를 확인하지 못했습니다. 내 Threads 게시물의 숫자 미디어 ID와 계정 연결을 확인하세요.')
  const numeric = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,39}$/.test(value)
  const postPath = (value: unknown): string | null => {
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value) ||
        !/^https:\/\/(?:www\.)?threads\.(?:net|com)\/@[A-Za-z0-9_.]+\/post\/[A-Za-z0-9_-]+\/?(?:[?#].*)?$/.test(value)) return null
    try {
      const url = new URL(value)
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !['threads.net', 'www.threads.net', 'threads.com', 'www.threads.com'].includes(url.hostname) ||
          !/^\/@[A-Za-z0-9_.]+\/post\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return null
      return url.pathname.replace(/\/$/, '')
    } catch { return null }
  }
  const input = typeof identifier === 'string' ? identifier.trim() : ''
  let mediaId = numeric(input) ? input : null
  const path = mediaId ? null : postPath(input)
  if ((!mediaId && !path) || isMockMode() || !credential.token || !numeric(credential.userId)) throw invalid()
  const assertCurrent = () => {
    const current = getSettings({ strict: true })
    if (current.threads_access_token !== credential.token || current.token_credential_revision !== credential.revision ||
        current.threads_user_id !== credential.userId) throw new Error('조회 중 계정 연결이 변경됐습니다. 다시 확인하세요.')
  }
  const read = async <T>(endpoint: string, fields: string, after?: string): Promise<T> => {
    assertCurrent()
    const result = await request<T>('GET', endpoint, {
      fields, access_token: credential.token, ...(endpoint.includes('/') ? { limit: 50, after } : {}),
    }, { label: isReply ? 'getConversationPublicationEvidence' : 'getPublicationEvidence', expectedCredential: credential })
    assertCurrent()
    return result
  }
  const profile = await read<ThreadsProfile>('me', 'id,username')
  if (profile.id !== credential.userId || typeof profile.username !== 'string' || !profile.username) throw invalid()
  const fields = 'id,owner,text,media_type,timestamp,username,permalink'
  type Detail = ThreadsPost & { owner?: { id?: string }; username?: string }
  // Numeric IDs get direct ownership proof before spending requests on list membership.
  let detail = mediaId ? await read<Detail>(mediaId, fields) : null
  if (detail && (detail.id !== mediaId || detail.owner?.id !== profile.id)) throw invalid()
  let found: ThreadsReply | undefined
  let after: string | undefined
  const cursors = new Set<string>()
  for (let page = 0; page < 3; page++) {
    // Root membership comes from the own-threads edge, not an unsupported detail is_reply field.
    const result = await read<Paged<ThreadsReply>>(isReply ? 'me/replies' : 'me/threads',
      isReply ? 'id,permalink,is_reply,replied_to' : 'id,permalink', after)
    if (!Array.isArray(result.data) || result.data.length > 50) throw invalid()
    const matches = result.data.filter((item) => item && (mediaId ? item.id === mediaId : postPath(item.permalink) === path))
    if (matches.length > 1) throw invalid()
    if (matches.length === 1) { found = matches[0]; break }
    // Never follow provider-supplied URLs: even same-origin GETs can mutate tokens.
    if (!result.paging?.next) break
    after = result.paging.cursors?.after
    if (typeof after !== 'string' || !after || after.length > 2048 || cursors.has(after)) throw invalid()
    cursors.add(after)
  }
  if (!found || !numeric(found.id)) throw new Error('최근 게시물 150개 안에서 증거를 찾지 못했습니다. 숫자 미디어 ID를 확인하세요. 확인되지 않은 글은 재게시하지 마세요.')
  mediaId = found.id
  detail ??= await read<Detail>(mediaId, fields)
  const permalinkPath = postPath(detail.permalink)
  const mediaType = detail.media_type === 'TEXT_POST' ? 'TEXT' : detail.media_type
  if (detail.id !== mediaId || detail.owner?.id !== profile.id || detail.username !== profile.username ||
      typeof detail.text !== 'string' || typeof detail.timestamp !== 'string' || !permalinkPath ||
      postPath(found.permalink) !== permalinkPath || (path && path !== permalinkPath) ||
      !['TEXT', 'IMAGE', 'VIDEO', 'CAROUSEL'].includes(mediaType ?? '') ||
      (!isReply && (found.is_reply === true || found.replied_to != null)) ||
      (isReply && (found.is_reply !== true || !numeric(found.replied_to?.id)))) throw invalid()
  assertCurrent()
  return { id: mediaId, ownerId: profile.id, text: detail.text, mediaType: mediaType as MediaType,
    timestamp: detail.timestamp, permalink: `https://www.threads.com${permalinkPath}`,
    replyToId: isReply ? found.replied_to!.id : null }
}

/* ── 답글 조회 ────────────────────────────────────────────── */

/**
 * 답글 숨김 상태. 6가지 값이 있고 `NOT_HUSHED` 만 "정상 노출" 이다.
 * (`UNHUSHED` 는 숨겼다가 다시 푼 상태 — 노출되지만 이력이 남는다.)
 */
export type HideStatus =
  | 'NOT_HUSHED'
  | 'UNHUSHED'
  | 'HIDDEN'
  | 'COVERED'
  | 'BLOCKED'
  | 'RESTRICTED'

export type ThreadsReply = {
  id: string
  text?: string
  /** 비공개 계정이면 null 이 온다 (문서: public users and your own user 만) */
  username?: string | null
  permalink?: string | null
  timestamp?: string
  media_type?: string
  shortcode?: string
  has_replies?: boolean
  root_post?: { id: string }
  replied_to?: { id: string }
  is_reply?: boolean
  /** 내가 쓴 답글인지. username 비교보다 안전하다 (비공개 계정에서 username 이 null) */
  is_reply_owned_by_me?: boolean
  hide_status?: HideStatus
}

// media_url·thumbnail_url — 댓글에 단 사진을 답글 초안이 함께 보도록 받는다
const REPLY_FIELDS =
  'id,text,username,permalink,timestamp,media_type,media_url,thumbnail_url,shortcode,has_replies,' +
  'root_post,replied_to,is_reply,is_reply_owned_by_me,hide_status'

type Paged<T> = {
  data?: T[]
  paging?: { cursors?: { before?: string; after?: string }; next?: string; previous?: string }
}

export type ConversationCredential = ApiCredential & { userId: string }
export type ConversationPage = { replies: ThreadsReply[]; nextCursor: string | null }

/** Read one page of a root post's conversation; the caller owns pagination and persistence. */
export async function getConversation(
  mediaId: string,
  opts: { after?: string | null; limit?: number; expectedCredential?: ConversationCredential } = {},
): Promise<ConversationPage> {
  if (isMockMode()) return { replies: mockConversation(mediaId), nextCursor: null }

  const invalid = () => new ThreadsApiError('Threads 댓글 페이지 또는 조회 요청이 올바르지 않습니다.', 400,
    undefined, undefined, undefined, undefined, false)
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
  const numeric = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,39}$/.test(value)
  const cursor = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
    value.length <= 2048 && !/\s/.test(value) && [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
  if (!numeric(mediaId) || !object(opts)) throw invalid()
  const { after } = opts
  const limit = opts.limit === undefined ? 50 : opts.limit
  if ((after !== undefined && after !== null && !cursor(after)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 50) throw invalid()

  const settings = getSettings({ strict: true })
  const selected = opts.expectedCredential === undefined
    ? { token: settings.threads_access_token, revision: settings.token_credential_revision, userId: settings.threads_user_id }
    : opts.expectedCredential
  if (!object(selected) || typeof selected.token !== 'string' || !selected.token.trim() ||
      !Number.isSafeInteger(selected.revision) || selected.revision < 0 || typeof selected.userId !== 'string') throw invalid()
  const expectedCredential: ConversationCredential = { ...selected }
  const assertCurrent = () => {
    const current = getSettings({ strict: true })
    if (current.threads_access_token !== expectedCredential.token ||
        current.token_credential_revision !== expectedCredential.revision || current.threads_user_id !== expectedCredential.userId) {
      throw new ThreadsRequestPausedError({ reason: 'auth', until: null, message: '조회 중 계정 연결이 변경돼 댓글 조회를 중단했습니다.' })
    }
  }

  assertCurrent()
  let res: unknown
  try {
    res = await request<unknown>('GET', `${mediaId}/conversation`, {
      fields: REPLY_FIELDS, reverse: 'false', limit, access_token: expectedCredential.token, after,
    }, { label: 'getConversation', expectedCredential })
  } catch (error) {
    // The shared transport rejects invalid JSON/non-object roots before page validation.
    if (error instanceof ThreadsApiError && error.status === 0 && error.message === 'Threads API 응답 형식이 올바르지 않습니다.') throw invalid()
    throw error
  } finally {
    assertCurrent()
  }

  if (!object(res) || !Array.isArray(res.data) || res.data.length > limit) throw invalid()
  for (const item of res.data) {
    if (!object(item) || !numeric(item.id) ||
        ['text', 'timestamp', 'media_type', 'shortcode'].some((key) => key in item && typeof item[key] !== 'string') ||
        ['username', 'permalink'].some((key) => key in item && item[key] !== null && typeof item[key] !== 'string') ||
        ['has_replies', 'is_reply', 'is_reply_owned_by_me'].some((key) => key in item && typeof item[key] !== 'boolean') ||
        ('hide_status' in item && (typeof item.hide_status !== 'string' ||
          !['NOT_HUSHED', 'UNHUSHED', 'HIDDEN', 'COVERED', 'BLOCKED', 'RESTRICTED'].includes(item.hide_status))) ||
        ('root_post' in item && (!object(item.root_post) || item.root_post.id !== mediaId)) ||
        ('replied_to' in item && (!object(item.replied_to) || !numeric(item.replied_to.id)))) throw invalid()
  }

  let nextCursor: string | null = null
  if ('paging' in res) {
    const paging = res.paging
    if (!object(paging) || ('cursors' in paging && !object(paging.cursors))) throw invalid()
    const cursors = paging.cursors as Record<string, unknown> | undefined
    if (cursors && (('after' in cursors && !cursor(cursors.after)) || ('before' in cursors && !cursor(cursors.before)))) throw invalid()
    // next is only an indicator. Even same-origin URLs can point at token-mutating endpoints.
    if (paging.next !== undefined && paging.next !== null) {
      if (typeof paging.next !== 'string' || !paging.next.trim() || !cursor(cursors?.after) || cursors.after === after) throw invalid()
      nextCursor = cursors.after
    }
  }
  return { replies: res.data as ThreadsReply[], nextCursor }
}

export type OwnThread = { id: string; text: string | null; permalink: string | null; timestamp: string | null }

/** 내 원글 중 since 이후 것을 최대 150개 읽는다. complete=false 면 목록 끝까지 읽지 못한 것이다. */
export async function listOwnThreads(
  since: string, credential: ConversationCredential,
): Promise<{ items: OwnThread[]; complete: boolean }> {
  if (isMockMode()) return { items: [], complete: false }
  const sinceSeconds = Math.floor(Date.parse(since) / 1000)
  if (!Number.isFinite(sinceSeconds) || !credential.token) {
    throw new ThreadsApiError('내 게시물 목록 조회 요청이 올바르지 않습니다.', 400, undefined, undefined, undefined, undefined, false)
  }
  const text = (value: unknown) => (typeof value === 'string' ? value : null)
  const items: OwnThread[] = []
  const cursors = new Set<string>()
  let after: string | undefined
  for (let page = 0; page < 3; page++) {
    const res = await request<Paged<OwnThread>>('GET', 'me/threads', {
      fields: 'id,text,permalink,timestamp', since: sinceSeconds, limit: 50, after, access_token: credential.token,
    }, { label: 'listOwnThreads', expectedCredential: credential })
    if (!Array.isArray(res.data)) throw new ThreadsApiError('Threads API 응답 형식이 올바르지 않습니다.', 0)
    for (const item of res.data) {
      if (item && typeof item.id === 'string') {
        items.push({ id: item.id, text: text(item.text), permalink: text(item.permalink), timestamp: text(item.timestamp) })
      }
    }
    if (!res.paging?.next) return { items, complete: true }
    // Never follow provider-supplied URLs; only the cursor.
    after = res.paging.cursors?.after
    if (typeof after !== 'string' || !after || cursors.has(after)) break
    cursors.add(after)
  }
  return { items, complete: false }
}

/**
 * 모의 답글. ID 를 mediaId 에서 결정적으로 만든다 — 잡을 여러 번 돌려도 같은 ID 가 나와야
 * `threads_reply_id` UNIQUE 중복 방어가 실제로 검증된다 (매번 새 ID 면 무한히 쌓인다).
 */
function mockConversation(mediaId: string): ThreadsReply[] {
  const base = `https://www.threads.net/@mock/post`
  return [
    {
      id: `${mediaId}_reply_1`,
      text: '저도 저녁 러닝 시작했는데 3km 넘어가면 자꾸 걷게 되네요. 처음엔 어떻게 버티셨어요?',
      username: 'mock_runner',
      permalink: `${base}/${mediaId}_reply_1`,
      timestamp: nowIso(),
      is_reply: true,
      is_reply_owned_by_me: false,
      hide_status: 'NOT_HUSHED',
    },
    {
      id: `${mediaId}_reply_2`,
      text: '다이어트 보조제 무료체험 DM 주세요 링크 bit.ly/xxxx 100% 환급 보장',
      username: 'mock_spam_shop',
      permalink: `${base}/${mediaId}_reply_2`,
      timestamp: nowIso(),
      is_reply: true,
      is_reply_owned_by_me: false,
      hide_status: 'NOT_HUSHED',
    },
    {
      // 내가 쓴 답글 — reply-monitor 가 걸러내야 한다
      id: `${mediaId}_reply_3`,
      text: '저도 처음엔 2km도 힘들었어요!',
      username: 'mock_account',
      permalink: `${base}/${mediaId}_reply_3`,
      timestamp: nowIso(),
      is_reply: true,
      is_reply_owned_by_me: true,
      hide_status: 'NOT_HUSHED',
    },
    {
      // username/permalink 가 null 인 비공개 계정 — NULL 방어 경로 검증용
      id: `${mediaId}_reply_4`,
      text: '기록 방법 궁금해요',
      username: null,
      permalink: null,
      timestamp: nowIso(),
      is_reply: true,
      is_reply_owned_by_me: false,
      hide_status: 'NOT_HUSHED',
    },
  ]
}

/**
 * 답글 숨기기/해제. 최상위 답글을 숨기면 중첩 답글도 함께 숨겨진다.
 * (문서: 중첩 답글만 따로 지정할 수는 없다.)
 */
export async function manageReply(replyId: string, hide: boolean): Promise<void> {
  if (isMockMode()) {
    logInfo('threads', `[모의] 답글 ${hide ? '숨김' : '숨김 해제'}`, { replyId })
    return
  }
  await request<{ success?: boolean }>('POST', `${replyId}/manage_reply`, {}, {
    label: 'manageReply',
    body: { hide: hide ? 'true' : 'false', access_token: accessToken() },
  })
  logInfo('threads', `답글 ${hide ? '숨김' : '숨김 해제'}`, { replyId })
}

/* ── 인사이트 ─────────────────────────────────────────────── */

/**
 * 인사이트 응답의 한 항목.
 *
 * **metric 마다 값이 들어오는 자리가 다르다** — 이 API 의 가장 큰 함정이다.
 * - 계정 `views` → `values[]` 시계열 (`end_time` 포함)
 * - `likes/replies/reposts/quotes/followers_count` → `total_value.value`
 * - `clicks` → `link_total_values[]` (링크별로 쪼개져 온다)
 *
 * 그래서 파서 하나가 세 자리를 순서대로 훑는다. metric 이름으로 분기하지 않는 이유:
 * 문서에 없는 metric 이 추가되거나 응답 형태가 바뀌어도 값을 놓치지 않게 하려는 것이다.
 */
type InsightItem = {
  name?: string
  period?: string
  values?: { value?: number; end_time?: string }[]
  total_value?: { value?: number }
  link_total_values?: { value?: number; link_url?: string }[]
}

/** metric 이름 → 값. 응답에 없거나 형태를 알 수 없으면 null (0 과 구분해야 한다). */
export type InsightMap = Record<string, number | null>

export type InsightsCredential = Readonly<ApiCredential & { userId: string }>

function insightsContext(provided?: InsightsCredential) {
  const settings = getSettings({ strict: true })
  const selected = provided === undefined
    ? { token: settings.threads_access_token, revision: settings.token_credential_revision, userId: settings.threads_user_id }
    : provided
  const changed = () => new ThreadsRequestPausedError({
    reason: 'auth', until: null, message: '조회 중 계정 연결이 변경돼 인사이트 조회를 중단했습니다.',
  })
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) throw changed()
  const expectedCredential: InsightsCredential = { token: selected.token, revision: selected.revision, userId: selected.userId }
  if (typeof expectedCredential.token !== 'string' || !expectedCredential.token.trim() ||
      !Number.isSafeInteger(expectedCredential.revision) || expectedCredential.revision < 0 ||
      typeof expectedCredential.userId !== 'string' || !expectedCredential.userId.trim()) throw changed()
  const assertCurrent = () => {
    const current = getSettings({ strict: true })
    if (current.threads_access_token !== expectedCredential.token ||
        current.token_credential_revision !== expectedCredential.revision || current.threads_user_id !== expectedCredential.userId) {
      throw changed()
    }
  }
  assertCurrent()
  return { expectedCredential, assertCurrent }
}

function sumValues(rows: { value?: number }[]): number | null {
  let total = 0
  let found = false
  for (const r of rows) {
    if (typeof r.value !== 'number') continue
    total += r.value
    found = true
  }
  return found ? total : null
}

/**
 * 한 항목에서 숫자 하나를 뽑는다.
 *
 * 시계열(`values[]`)은 합산한다 — 스냅샷의 목적은 "이 시점까지의 누적" 이고,
 * 구간 시계열을 그대로 쓰면 마지막 구간 값만 남아 추이가 들쭉날쭉해진다.
 * `clicks` 는 링크별로 쪼개져 오므로 합쳐야 전체 클릭수가 된다.
 */
function insightValue(item: InsightItem): number | null {
  if (typeof item.total_value?.value === 'number') return item.total_value.value
  if (item.link_total_values?.length) return sumValues(item.link_total_values)
  if (item.values?.length) return sumValues(item.values)
  return null
}

function toInsightMap(items: InsightItem[], requested: string[]): InsightMap {
  const out: InsightMap = {}
  for (const m of requested) out[m] = null
  for (const item of items) {
    if (!item.name) continue
    out[item.name] = insightValue(item)
  }
  return out
}

/** 계정 인사이트에서 쓰는 metric — `followers_count` 는 아래 이유로 따로 부른다. */
export const USER_TOTAL_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes', 'clicks']

/**
 * 계정 인사이트.
 *
 * **`followers_count` 를 같은 호출에 섞지 않는다.** 이 metric 은 `since`/`until` 을
 * 지원하지 않아 조합에 따라 요청 전체가 거부될 수 있고, Graph API 는 metric 하나가
 * 잘못되면 응답 전체를 에러로 돌려준다. 팔로워 수는 대시보드의 핵심 지표라
 * 나머지 지표의 실패에 끌려 내려가면 안 된다 → 호출을 분리해 실패를 격리한다.
 *
 * `since`/`until` 은 쓰지 않는다. 2024-04-13 이전 값은 거부되고, 우리가 필요한 것은
 * 구간 합이 아니라 "지금까지의 누적" 이라 기본 응답으로 충분하다.
 */
export async function getUserInsights(
  metrics: string[], opts: { expectedCredential?: InsightsCredential } = {},
): Promise<InsightMap> {
  if (isMockMode()) return mockUserInsights(metrics)

  const context = insightsContext(opts.expectedCredential)
  try {
    const res = await request<{ data?: InsightItem[] }>(
      'GET',
      `${encodeURIComponent(context.expectedCredential.userId)}/threads_insights`,
      { metric: metrics.join(','), access_token: context.expectedCredential.token },
      { label: `getUserInsights(${metrics.join(',')})`, ...context },
    )
    return toInsightMap(res.data ?? [], metrics)
  } finally {
    context.assertCurrent()
  }
}

/** 게시물 인사이트의 기본 metric. `shares` 는 지원되지 않는 계정이 있어 뒤에 둔다. */
export const MEDIA_CORE_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes']
const MEDIA_ALL_METRICS = [...MEDIA_CORE_METRICS, 'shares']

/**
 * 게시물 인사이트.
 *
 * 중첩 답글의 수치는 포함되지 않고(문서 명시), `REPOST_FACADE` 게시물은 빈 배열이 온다
 * → 그 경우 값이 전부 null 이 되므로 호출자가 저장을 건너뛰어야 한다.
 *
 * `shares` 가 거부되면(잘못된 파라미터) 핵심 metric 으로 한 번 더 시도한다.
 * metric 하나 때문에 게시물 지표 전체를 잃는 것이 더 큰 손해다.
 */
export async function getMediaInsights(
  mediaId: string, opts: { expectedCredential?: InsightsCredential } = {},
): Promise<InsightMap> {
  if (isMockMode()) return mockMediaInsights(mediaId)

  const context = insightsContext(opts.expectedCredential)
  const fetchWith = async (metrics: string[]) => {
    context.assertCurrent()
    try {
      const res = await request<{ data?: InsightItem[] }>(
        'GET',
        `${encodeURIComponent(mediaId)}/insights`,
        { metric: metrics.join(','), access_token: context.expectedCredential.token },
        { label: 'getMediaInsights', ...context },
      )
      return toInsightMap(res.data ?? [], metrics)
    } finally {
      context.assertCurrent()
    }
  }

  try {
    return await fetchWith(MEDIA_ALL_METRICS)
  } catch (e) {
    context.assertCurrent()
    // code 100 = 잘못된 파라미터. 지원되지 않는 metric 이 섞였을 때 나온다.
    // 계정 차단(code 200)은 isPermissionError 범위(200~299)에 걸리지만 metric 과 무관하다 →
    // 여기서 제외하지 않으면 게시물마다 호출이 두 번씩 나가며 전부 같은 오류로 실패한다.
    if (e instanceof ThreadsApiError && !e.isAccessBlocked && !e.isAuthError && !e.isRateLimited && e.code === 100) {
      logWarn('threads', 'shares 지표를 지원하지 않아 핵심 지표만 수집합니다', { mediaId })
      return await fetchWith(MEDIA_CORE_METRICS)
    }
    throw e
  } finally {
    context.assertCurrent()
  }
}

/**
 * 모의 계정 지표. **날짜와 시각에 따라 단조 증가**하게 만든다 —
 * 난수를 쓰면 추이 차트가 톱니처럼 흔들려 축·간격 버그를 눈으로 잡을 수 없다.
 */
function mockUserInsights(metrics: string[]): InsightMap {
  const day = Math.floor(Date.now() / 86_400_000) - 20_600 // 2026년 중반 기준 0 근처
  const hour = new Date().getUTCHours()
  const base = Math.max(1, day * 24 + hour)
  const table: InsightMap = {
    followers_count: 120 + day * 3,
    views: base * 37,
    likes: base * 4,
    replies: Math.floor(base * 0.7),
    reposts: Math.floor(base * 0.2),
    quotes: Math.floor(base * 0.1),
    clicks: Math.floor(base * 0.3),
  }
  const out: InsightMap = {}
  for (const m of metrics) out[m] = table[m] ?? null
  return out
}

/** 모의 게시물 지표. 게시물 ID 로 결정적으로 만든다 (재수집해도 같은 값). */
function mockMediaInsights(mediaId: string): InsightMap {
  let h = 0
  for (const ch of mediaId) h = (h * 31 + ch.charCodeAt(0)) % 100_000
  return {
    views: 150 + (h % 900),
    likes: 5 + (h % 40),
    replies: h % 7,
    reposts: h % 3,
    quotes: h % 2,
    shares: h % 4,
  }
}

/* ── 쿼터 ─────────────────────────────────────────────────── */

export type PublishingLimit = {
  /** 24시간 이동 윈도우 기준 사용량 */
  quotaUsage: number
  quotaTotal: number
  replyUsage: number
  replyTotal: number
}

type LimitRow = {
  quota_usage?: number
  config?: { quota_total?: number; quota_duration?: number }
  reply_quota_usage?: number
  reply_config?: { quota_total?: number }
}

/**
 * 게시 쿼터 사용량. 게시 직전에 확인해 한도에 닿으면 skip 한다.
 * 필드명이 응답에서 스네이크케이스라 여기서 한 번만 정규화한다.
 *
 * `delete_quota_usage` / `delete_config` 는 요청하지 않는다 — 실측 결과 이 두 필드는
 * 단독으로 요청해도 Threads API 가 500 `{"code":1,"message":"An unknown error occurred"}`
 * 을 돌려주고, 다른 필드와 같이 넣으면 응답 전체가 500 이 된다(2026-08 확인).
 * 우리는 게시물을 삭제하지 않으므로 삭제 쿼터는 애초에 필요가 없다.
 */
export async function getPublishingLimit(): Promise<PublishingLimit> {
  if (isMockMode()) {
    return { quotaUsage: 0, quotaTotal: 250, replyUsage: 0, replyTotal: 1000 }
  }
  const res = await request<{ data?: LimitRow[] }>('GET', `${userId()}/threads_publishing_limit`, {
    fields: 'quota_usage,config,reply_quota_usage,reply_config',
    access_token: accessToken(),
  }, { label: 'getPublishingLimit' })

  const row = res.data?.[0]
  if (!row || ![row.quota_usage, row.config?.quota_total, row.reply_quota_usage, row.reply_config?.quota_total]
    .every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    throw new ThreadsApiError('게시 할당량을 확인할 수 없어 게시를 보류합니다.', 0)
  }
  return {
    quotaUsage: row.quota_usage!,
    quotaTotal: row.config!.quota_total!,
    replyUsage: row.reply_quota_usage!,
    replyTotal: row.reply_config!.quota_total!,
  }
}

/* ── 토큰 교환 / 갱신 ─────────────────────────────────────── */

export type TokenResult = {
  accessToken: string
  /** 초 단위 (long-lived 는 약 5,184,000 = 60일) */
  expiresIn: number
  obtainedAt: string
  expiresAt: string
}

function toTokenResult(accessTokenValue: string, expiresIn: number): TokenResult {
  if (typeof accessTokenValue !== 'string' || !accessTokenValue || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 31_536_000) {
    throw new ThreadsApiError('토큰 응답의 값이나 만료 시간이 올바르지 않습니다.', 0)
  }
  const obtained = new Date()
  return {
    accessToken: accessTokenValue,
    expiresIn,
    obtainedAt: toIso(obtained),
    expiresAt: toIso(new Date(obtained.getTime() + expiresIn * 1000)),
  }
}

/** OAuth: authorization code → short-lived(1시간) 토큰. code 는 1회용. */
export async function exchangeCodeForToken(
  code: string,
  opts: { appId: string; appSecret: string; redirectUri: string },
): Promise<{ accessToken: string; userId: string }> {
  const res = await request<{ access_token: string; user_id: number | string }>(
    'POST',
    `${GRAPH}/oauth/access_token`,
    {},
    {
      label: 'exchangeCodeForToken',
      body: {
        client_id: opts.appId,
        client_secret: opts.appSecret,
        grant_type: 'authorization_code',
        redirect_uri: opts.redirectUri,
        code,
      },
    },
  )
  return { accessToken: res.access_token, userId: String(res.user_id) }
}

/** short-lived → long-lived(60일) 교환. */
export async function exchangeForLongLivedToken(
  shortLivedToken: string,
  appSecret: string,
): Promise<TokenResult> {
  const res = await request<{ access_token: string; expires_in: number }>(
    'GET',
    `${GRAPH}/access_token`,
    {
      grant_type: 'th_exchange_token',
      client_secret: appSecret,
      access_token: shortLivedToken,
    },
    { label: 'exchangeForLongLivedToken' },
  )
  return toTokenResult(res.access_token, res.expires_in)
}

/**
 * long-lived 토큰 갱신. 발급 후 24시간이 지났고 아직 만료되지 않았을 때만 가능.
 * 60일간 한 번도 갱신하지 않으면 영구 만료되고 복구 방법이 없다.
 */
export async function refreshToken(token?: string): Promise<TokenResult> {
  if (isMockMode()) return toTokenResult('mock-token', 5_184_000)
  const res = await request<{ access_token: string; expires_in: number }>(
    'GET',
    `${GRAPH}/refresh_access_token`,
    { grant_type: 'th_refresh_token', access_token: token ?? accessToken() },
    { label: 'refreshToken' },
  )
  logInfo('threads', '토큰 갱신 성공', { expiresIn: res.expires_in, at: nowIso() })
  return toTokenResult(res.access_token, res.expires_in)
}

/** 사용자를 보낼 인증 URL. scope 는 콤마 구분. */
export function buildAuthorizeUrl(opts: {
  appId: string
  redirectUri: string
  scopes: string[]
  state: string
}): string {
  const url = new URL('https://threads.net/oauth/authorize')
  url.searchParams.set('client_id', opts.appId)
  url.searchParams.set('redirect_uri', opts.redirectUri)
  url.searchParams.set('scope', opts.scopes.join(','))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', opts.state)
  return url.toString()
}

export const REQUIRED_SCOPES = [
  'threads_basic',
  'threads_content_publish',
  'threads_read_replies',
  'threads_manage_replies',
  'threads_manage_insights',
]
