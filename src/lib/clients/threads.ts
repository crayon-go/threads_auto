/**
 * Threads Graph API 클라이언트.
 *
 * 설계 원칙
 * - 토큰은 .env 가 아니라 DB(settings)에서 읽는다. 자동 갱신이 파일을 고치지 않아도 되게 하기 위함.
 * - THREADS_MOCK=1 이면 네트워크를 타지 않고 가짜 응답을 만든다 (토큰 없이 개발).
 * - 모든 호출은 activity_log 에 남는다. 실패 원인을 나중에 추적할 수 있어야 한다.
 * - 응답 파싱은 각 서비스가 아니라 여기서 끝낸다. 서비스는 타입이 붙은 객체만 받는다.
 */
import { isMockMode } from '@/lib/env'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { noteApiBlocked } from '@/lib/api-block'
import { getSettings } from '@/lib/settings'
import { nowIso, toIso } from '@/lib/time'

const GRAPH = 'https://graph.threads.net'
const VERSION = 'v1.0'

/* ── 에러 ─────────────────────────────────────────────────── */

export class ThreadsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number,
    readonly type?: string,
    readonly fbtraceId?: string,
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
    return this.code === 10 || (this.code !== undefined && this.code >= 200 && this.code <= 299)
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

/* ── 저수준 요청 ───────────────────────────────────────────── */

type QueryValue = string | number | boolean | undefined | null

function buildUrl(path: string, query: Record<string, QueryValue>): string {
  // path 가 절대 URL(oauth 엔드포인트 등)이면 그대로 쓴다
  const base = path.startsWith('http') ? path : `${GRAPH}/${VERSION}/${path.replace(/^\//, '')}`
  const url = new URL(base)
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    url.searchParams.set(k, String(v))
  }
  return url.toString()
}

/** 로그와 예외 메시지에서 토큰을 지운다. 로그 파일에 시크릿이 남지 않게. */
function redact(s: string): string {
  return s.replace(/(access_token=)[^&\s]+/g, '$1<redacted>')
}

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
  opts: { label: string; body?: Record<string, QueryValue> } = { label: path },
): Promise<T> {
  const url = buildUrl(path, method === 'GET' ? query : {})

  const init: RequestInit = { method, headers: { Accept: 'application/json' } }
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

  let res: Response
  try {
    res = await fetch(url, init)
  } catch (e) {
    logError('threads', `${opts.label} 네트워크 실패`, { url: redact(url), error: e })
    throw new ThreadsApiError(
      `Threads API 연결 실패 (${opts.label}). 네트워크를 확인하세요.`,
      0,
    )
  }

  logRateLimit(res, opts.label)

  const raw = await res.text()
  let parsed: unknown
  try {
    parsed = raw ? JSON.parse(raw) : {}
  } catch {
    parsed = { error: { message: raw.slice(0, 300) } }
  }

  if (!res.ok) {
    const err = (parsed as MetaErrorBody).error ?? {}
    const apiError = new ThreadsApiError(
      err.message || `HTTP ${res.status}`,
      res.status,
      err.code,
      err.error_subcode,
      err.type,
      err.fbtrace_id,
    )
    logError('threads', `${opts.label} 실패: ${apiError.message}`, {
      status: res.status,
      code: err.code,
      subcode: err.error_subcode,
      url: redact(url),
    })
    // 차단은 여기서만 알 수 있다. 실패 종류가 다르면(쿼터·잘못된 파라미터) 상태를 건드리지
    // 않는다 — 그런 실패는 차단이 풀렸다는 근거가 못 된다.
    if (apiError.isAccessBlocked) noteApiBlocked(true)
    throw apiError
  }

  // 성공했으면 차단이 풀린 것이다. 사용자가 Meta 쪽에서 해결한 뒤 화면이 스스로 정상으로
  // 돌아가야 한다 — 그러려면 성공 응답도 관측해야 한다.
  noteApiBlocked(false)
  return parsed as T
}

/**
 * Meta 는 사용량을 응답 헤더로 알려준다. 한도에 가까워지면 경고로 남긴다.
 * 헤더가 없는 엔드포인트도 있어서 없으면 조용히 지나간다.
 */
function logRateLimit(res: Response, label: string) {
  const raw = res.headers.get('x-app-usage') || res.headers.get('X-App-Usage')
  if (!raw) return
  try {
    const usage = JSON.parse(raw) as Record<string, number>
    const peak = Math.max(...Object.values(usage).filter((n) => typeof n === 'number'))
    if (peak >= 80) {
      logWarn('threads', `API 사용량 ${peak}% (${label}) — 한도에 근접했습니다`, usage)
    }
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
  }, { label: 'getProfile' })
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
export async function createContainer(input: CreateContainerInput): Promise<string> {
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
  })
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

const REPLY_FIELDS =
  'id,text,username,permalink,timestamp,media_type,shortcode,has_replies,' +
  'root_post,replied_to,is_reply,is_reply_owned_by_me,hide_status'

type Paged<T> = {
  data?: T[]
  paging?: { cursors?: { before?: string; after?: string }; next?: string; previous?: string }
}

/**
 * 게시물의 답글 전체(중첩 포함)를 평탄화해 가져온다.
 *
 * **루트 게시물에만 호출해야 한다** — 문서에 "is only intended to be used on the
 * root-level threads with replies" 라고 명시돼 있다. 답글 ID 로 부르면 결과를 보장하지 않는다.
 *
 * 페이지네이션은 `paging.next` 를 따라간다. next 는 access_token 까지 담긴 절대 URL 이라
 * request() 의 절대경로 처리에 그대로 넘긴다.
 */
export async function getConversation(
  mediaId: string,
  opts: { limit?: number; maxPages?: number } = {},
): Promise<ThreadsReply[]> {
  if (isMockMode()) return mockConversation(mediaId)

  const out: ThreadsReply[] = []
  // 오래된 답글이 먼저 오게 한다 (reverse=false) — 대화 순서대로 저장되어야 읽기 쉽다
  let query: Record<string, QueryValue> = {
    fields: REPLY_FIELDS,
    reverse: 'false',
    limit: opts.limit ?? 50,
    access_token: accessToken(),
  }
  let path: string | undefined = `${mediaId}/conversation`
  const maxPages = opts.maxPages ?? 3

  for (let page = 0; page < maxPages && path; page++) {
    const res: Paged<ThreadsReply> = await request<Paged<ThreadsReply>>('GET', path, query, {
      label: 'getConversation',
    })
    out.push(...(res.data ?? []))
    path = res.paging?.next
    query = {} // next URL 에 필드·토큰·커서가 모두 들어 있다
  }
  return out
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

/* ── 키워드 검색 ──────────────────────────────────────────── */

export type KeywordHit = {
  id: string
  text?: string
  username?: string | null
  permalink?: string | null
  timestamp?: string
  media_type?: string
  has_replies?: boolean
  is_reply?: boolean
  is_quote_post?: boolean
}

const SEARCH_FIELDS = 'id,text,username,permalink,timestamp,media_type,has_replies,is_reply,is_quote_post'

/**
 * 키워드 검색. `threads_keyword_search` 가 **미승인이면 내 게시물만** 반환된다
 * (문서: "the search will be performed only on posts owned by the authenticated user").
 * 오류가 아니라 조용히 범위가 좁아지므로, 승인 여부는 결과를 보고 판별해야 한다 →
 * keyword-scout 가 담당한다.
 *
 * 쿼터는 24시간 2,200 쿼리이고 **결과 0건인 쿼리는 차감되지 않는다.**
 */
export async function keywordSearch(
  keyword: string,
  opts: { searchType?: 'TOP' | 'RECENT'; limit?: number; sinceUnix?: number } = {},
): Promise<KeywordHit[]> {
  if (isMockMode()) return mockKeywordHits(keyword)

  const res = await request<Paged<KeywordHit>>(
    'GET',
    'keyword_search',
    {
      q: keyword,
      search_type: opts.searchType ?? 'RECENT',
      search_mode: 'KEYWORD',
      limit: opts.limit ?? 25,
      since: opts.sinceUnix,
      fields: SEARCH_FIELDS,
      access_token: accessToken(),
    },
    { label: 'keywordSearch' },
  )
  return res.data ?? []
}

/**
 * 모의 검색 결과. 남의 글을 섞어 반환해 초안 생성까지 흐름을 확인할 수 있게 한다.
 * (승인 여부 판정은 모의 데이터로 갱신하지 않는다 — keyword-scout 에서 막는다.)
 */
function mockKeywordHits(keyword: string): KeywordHit[] {
  const slug = keyword.replace(/\s+/g, '-')
  return [
    {
      id: `mock_hit_${slug}_1`,
      text: `${keyword} 3주째인데 체중이 하나도 안 빠져요. 다들 정체기 어떻게 넘기셨나요?`,
      username: 'mock_stranger_a',
      permalink: `https://www.threads.net/@mock_stranger_a/post/${slug}1`,
      timestamp: nowIso(),
      is_reply: false,
    },
    {
      id: `mock_hit_${slug}_2`,
      text: `${keyword} 관련 최저가 공동구매 링크입니다 서두르세요`,
      username: 'mock_stranger_b',
      permalink: `https://www.threads.net/@mock_stranger_b/post/${slug}2`,
      timestamp: nowIso(),
      is_reply: false,
    },
  ]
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
export async function getUserInsights(metrics: string[]): Promise<InsightMap> {
  if (isMockMode()) return mockUserInsights(metrics)

  const res = await request<{ data?: InsightItem[] }>(
    'GET',
    `${userId()}/threads_insights`,
    { metric: metrics.join(','), access_token: accessToken() },
    { label: `getUserInsights(${metrics.join(',')})` },
  )
  return toInsightMap(res.data ?? [], metrics)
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
export async function getMediaInsights(mediaId: string): Promise<InsightMap> {
  if (isMockMode()) return mockMediaInsights(mediaId)

  const fetchWith = async (metrics: string[]) => {
    const res = await request<{ data?: InsightItem[] }>(
      'GET',
      `${mediaId}/insights`,
      { metric: metrics.join(','), access_token: accessToken() },
      { label: 'getMediaInsights' },
    )
    return toInsightMap(res.data ?? [], metrics)
  }

  try {
    return await fetchWith(MEDIA_ALL_METRICS)
  } catch (e) {
    // code 100 = 잘못된 파라미터. 지원되지 않는 metric 이 섞였을 때 나온다.
    // 계정 차단(code 200)은 isPermissionError 범위(200~299)에 걸리지만 metric 과 무관하다 →
    // 여기서 제외하지 않으면 게시물마다 호출이 두 번씩 나가며 전부 같은 오류로 실패한다.
    if (e instanceof ThreadsApiError && !e.isAccessBlocked && (e.code === 100 || e.isPermissionError)) {
      logWarn('threads', 'shares 지표를 지원하지 않아 핵심 지표만 수집합니다', { mediaId })
      return fetchWith(MEDIA_CORE_METRICS)
    }
    throw e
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

  const row = res.data?.[0] ?? {}
  return {
    quotaUsage: row.quota_usage ?? 0,
    quotaTotal: row.config?.quota_total ?? 250,
    replyUsage: row.reply_quota_usage ?? 0,
    replyTotal: row.reply_config?.quota_total ?? 1000,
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
