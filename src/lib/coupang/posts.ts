/**
 * 쿠팡글 — 상품 이야기 본글 + 대가성 문구와 쿠팡 링크를 단 이어쓰기 (2026-11-07 사용자 결정).
 *
 * 흐름
 * 1. 하루 계획(planner)이 일상글 사이사이에, 게시 시간대(07~24시) 전체에 고르게 쿠팡글 슬롯(posts.kind='coupang')을 놓는다.
 * 2. 상품은 개편 때 정한 방향(육아·식품·술안주·셰프/밀키트·특가)에서 많이 팔리고 많이 누를 만한 것으로 고른다 (picker.ts).
 * 3. 예정 시각이 다가오면 fillCoupangSlot 이 상품을 고르고 본문을 쓴다. 승인 여부는 일반글과 같은 '자동 게시 모드' 를 따른다
 *    (2026-11-10 사용자: 게시글 자동화가 켜져 있고 쿠팡글 비율이 있으면 알아서 — 처음엔 승인 큐를 거쳤다).
 *    쿠팡 메뉴에서 직접 만들거나 다른 상품으로 바꾼 글은 일반글의 직접 만든 글처럼 승인을 거친다.
 *    쿠팡에 들어가지 못하면 그 슬롯은 일반글로 채운다 — 하루 글 수를 잃지 않는다.
 * 4. 본글이 올라가면 ensureCoupangLinks 가 이어쓰기(대가성 문구 + 링크)를 만들어 곧바로 올린다.
 *    본글을 승인할 때 같이 본 문구라 따로 승인받지 않는다.
 */
import { logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { clearResume, loadResume, saveResume } from '@/lib/services/resume-state'
import { withAiContext } from '@/lib/services/ai-usage'
import { beginGeneration, endGeneration, generationIsCurrent } from '@/lib/services/post-safety'
import { createDraft } from '@/lib/services/composer'
import { getPost, type PostRow } from '@/lib/services/queue'
import { nowIso, SQL_NOW } from '@/lib/time'
import { getSettings } from '@/lib/settings'
import { coupangApiConfigured } from './open-api'
import { openCoupangClient, type CoupangClient } from './partners'
import { makeHookImage } from './hook-image'
import { bindCoupangPhoto, collagePhotos, prepareCoupangPhoto, removeFiles, type PreparedPhoto } from './photo'
import { pickCoupangProduct, priceBand, type CoupangAngle, type CoupangPick } from './picker'

/** 쿠팡파트너스 링크 생성 화면 '활동 시 주의 사항' 의 필수 문구 그대로 (사용자 선택: 공식 문구) */
export const COUPANG_DISCLOSURE = '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.'

/** Threads 글 한 개의 글자 수 상한 */
const THREADS_TEXT_MAX = 500

/**
 * 링크 이어쓰기 — 대가성 문구, 상품 이야기와 링크(첫 링크가 링크 카드로 보인다), 그리고 '오늘 특가 모음'(골드박스) 링크 (2026-12-03 사용자 승인).
 * 수수료는 누른 사람이 24시간 안에 산 물건 전부에서 나와서, 누를 거리를 하나 더 준다. 골드박스 링크가 없던 글은 상품 링크만.
 * @param body linkBody 로 만든 상품명·가격대·아쉬운 점과 링크. 없으면(예전 글) 링크만
 */
export function linkPostText(url: string, extraUrl?: string | null, body?: string | null): string {
  const extra = extraUrl ? `\n\n오늘 쿠팡 특가 모음도 같이 둘게요 👉 ${extraUrl}` : ''
  const text = `${COUPANG_DISCLOSURE}\n\n${body?.trim() || url}`
  // 길면 특가 모음 링크부터 뺀다
  return text.length + extra.length <= THREADS_TEXT_MAX ? text + extra : text
}

/**
 * 링크 댓글의 상품 부분 (2026-12-14 사용자: 첫 답글에 제품명·가격대·단점 1줄 + 쿠팡 링크).
 * 상품 하나: "이름 · 2만 원대 / 아쉬운 점: … / 링크". 리스트형: "1. 이름 · 2만 원대 — 아쉬운 점 / 링크" 를 셋.
 * 너무 길면 아쉬운 점부터 뺀다.
 */
export function linkBody(pick: Pick<CoupangPick, 'url' | 'product' | 'note' | 'items'>): string {
  const head = (name: string, price: number | undefined) => [name, priceBand(price)].filter(Boolean).join(' · ')
  const build = (withDownside: boolean) => pick.items?.length
    ? pick.items.map((item, i) => `${i + 1}. ${head(item.name, item.product.salesPrice)}${withDownside && item.downside ? ` — ${item.downside}` : ''}\n${item.url}`).join('\n\n')
    : [head(pick.note.name, pick.product.salesPrice), withDownside && pick.note.downside ? `아쉬운 점: ${pick.note.downside}` : '', '', pick.url]
      .filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== '')).join('\n')
  const full = build(true)
  return COUPANG_DISCLOSURE.length + 2 + full.length <= THREADS_TEXT_MAX ? full : build(false)
}

/** 테스트가 가짜 쿠팡 창구를 꽂는다 */
let openClient: () => Promise<CoupangClient> = openCoupangClient
export function setCoupangClientFactory(fn: (() => Promise<CoupangClient>) | null): void {
  openClient = fn ?? openCoupangClient
}

/** 쿠팡파트너스 Open API 키가 있는지 (2026-12-03~, 그 전에는 로그인 정보) */
export function coupangReady(): boolean {
  return coupangApiConfigured()
}

const NO_KEY = '쿠팡파트너스 API 키가 없습니다. .env.local 에 COUPANG_ACCESS_KEY, COUPANG_SECRET_KEY 를 넣고 서버를 다시 켜세요.'

/**
 * 링크 꼬리표(subId) — 실적에서 어느 글의 링크인지 가른다 (2026-12-03). 쿠팡 계정을 네이버 블로그와 같이 써서
 * 날짜별 합계에는 블로그·프로필 링크 실적도 섞이는데, 꼬리표가 붙은 것만 Threads 쿠팡글의 실적이다.
 * 글 번호가 아직 없으면(직접 만들기) 시각으로 만든다 — 어느 글인지는 coupang_posts.sub_id 로 잇는다.
 */
export function subIdFor(postId?: number): string {
  return postId ? `th${postId}` : `thm${Date.now().toString(36)}`
}

/** 테스트가 사진 받기를 바꾼다 */
let preparePhoto: (url: string | undefined) => Promise<PreparedPhoto | null> = (url) => prepareCoupangPhoto(url)
export function setCoupangPhotoPreparer(fn: ((url: string | undefined) => Promise<PreparedPhoto | null>) | null): void {
  preparePhoto = fn ?? ((url) => prepareCoupangPhoto(url))
}

/**
 * 본글 사진 — 상품 사진을 바탕으로 만든 후킹 이미지 (2026-12-13 사용자). 못 만들면 상품 사진 그대로, 그것도 못 받으면 글만.
 * 예전(12/03~)에는 패션 글에만 모델 착용 사진을 붙였다.
 */
async function postPhoto(pick: CoupangPick): Promise<PreparedPhoto | null> {
  const product = pick.items ? await listPhoto(pick) : await preparePhoto(pick.product.image)
  if (!product) return null
  const title = pick.items ? pick.items.map((i) => i.name).join(' / ') : pick.product.title
  // 후킹 이미지가 어떤 이유로든 실패하면 상품 사진으로 올린다 — 이미지 때문에 쿠팡글을 버리지 않는다
  const hook = await makeHookImage({ productPhoto: product, title, angle: pick.angle, count: pick.items?.length, ...pick.image }).catch((error) => {
    logWarn('coupang', '후킹 이미지를 만들지 못해 상품 사진을 그대로 붙입니다', { error: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (!hook) return product
  await removeFiles([product.path])
  return hook
}

/** 리스트형 — 상품 사진 셋을 나란히 붙인 사진. 둘 미만만 받았으면 첫 상품 사진 하나 */
async function listPhoto(pick: CoupangPick): Promise<PreparedPhoto | null> {
  const got = (await Promise.all((pick.items ?? []).map((i) => preparePhoto(i.product.image)))).filter((p): p is PreparedPhoto => p !== null)
  const set = await collagePhotos(got).catch((error) => {
    logWarn('coupang', '리스트형 상품 사진을 붙이지 못해 첫 상품 사진만 씁니다', { error: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (!set) {
    await removeFiles(got.slice(1).map((p) => p.path))
    return got[0] ?? null
  }
  await removeFiles(got.map((p) => p.path))
  return set
}

async function pickWithClient(opts: { keyword?: string; angle?: CoupangAngle; postAt?: Date; subId: string }): Promise<{ pick: CoupangPick; photo: PreparedPhoto | null }> {
  const client = await openClient()
  let pick: CoupangPick
  try {
    pick = await pickCoupangProduct(client, opts)
  } finally {
    await client.close().catch(() => {})
  }
  return { pick, photo: await postPhoto(pick) }
}

function saveProduct(postId: number, pick: CoupangPick): void {
  const p = pick.product
  getDb().prepare(`INSERT INTO coupang_posts (post_id, keyword, angle, hook, product_id, item_id, vendor_item_id, title, image,
      sales_price, rating_average, rating_count, url, reason, sub_id, extra_url, format, link_note, items_json, link_post_id, created_at)
    VALUES (@post_id, @keyword, @angle, @hook, @product_id, @item_id, @vendor_item_id, @title, @image,
      @sales_price, @rating_average, @rating_count, @url, @reason, @sub_id, @extra_url, @format, @link_note, @items_json, NULL, ${SQL_NOW})
    ON CONFLICT(post_id) DO UPDATE SET keyword=excluded.keyword, angle=excluded.angle, hook=excluded.hook, product_id=excluded.product_id,
      item_id=excluded.item_id, vendor_item_id=excluded.vendor_item_id, title=excluded.title, image=excluded.image,
      sales_price=excluded.sales_price, rating_average=excluded.rating_average, rating_count=excluded.rating_count,
      url=excluded.url, reason=excluded.reason, sub_id=excluded.sub_id, extra_url=excluded.extra_url, format=excluded.format,
      link_note=excluded.link_note, items_json=excluded.items_json, created_at=excluded.created_at`)
    .run({
      post_id: postId, keyword: pick.keyword, angle: pick.angle, hook: pick.items ? 'list' : pick.hook ?? null,
      format: pick.items ? 'list' : null, link_note: linkBody(pick),
      items_json: pick.items ? JSON.stringify(pick.items.map((i) => ({ productId: i.product.productId, title: i.product.title, name: i.name,
        price: i.product.salesPrice ?? null, url: i.url, downside: i.downside }))) : null, product_id: p.productId, item_id: p.itemId ?? null,
      vendor_item_id: p.vendorItemId ?? null, title: p.title, image: p.image ?? null, sales_price: p.salesPrice ?? null,
      rating_average: p.ratingAverage ?? null, rating_count: p.ratingCount ?? null, url: pick.url, reason: pick.reason, sub_id: pick.subId ?? null, extra_url: pick.extraUrl ?? null,
    })
}

/** 쿠팡글을 쓴 결과를 글에 담는다. 생성 차례를 쥔 채로만 쓴다 — 그 사이 사람이 고쳤으면 버린다. */
function commit(postId: number, token: string, revision: number, { pick, photo }: { pick: CoupangPick; photo: PreparedPhoto | null }, status: 'pending' | 'approved'): boolean {
  const db = getDb()
  const removed: string[] = []
  const ok = db.transaction(() => {
    if (!generationIsCurrent(postId, token, revision)) return false
    const res = db.prepare(`UPDATE posts SET text=@text, kind='coupang', status=@status, generated_by='ai', error=NULL,
        media_type='TEXT', link_attachment=NULL, topic_tag=@topic_tag, point=@point, angle=NULL, voice=NULL,
        content_revision=content_revision+1, content_checked_at=@now, generation_token=NULL, generation_started_at=NULL,
        attempt_count=0, updated_at=${SQL_NOW}
      WHERE id=@id AND generation_token=@token AND content_revision=@revision`)
      .run({ text: pick.text, topic_tag: pick.topicTag ?? null, point: `쿠팡 · ${pick.product.title}`.slice(0, 200), now: nowIso(), id: postId, token, revision, status })
    if (res.changes !== 1) return false
    saveProduct(postId, pick)
    removed.push(...bindCoupangPhoto(postId, photo, pick.product.title))
    return true
  }).immediate()
  // 못 쓴 사진 파일, 바꾼 상품의 예전 사진 파일
  void removeFiles(ok ? removed : photo ? [photo.path] : [])
  return ok
}

/** 쿠팡글을 쓰지 못한 슬롯은 일반글로 돌린다 — 이어서 일반 생성기가 채운다. */
function demoteSlot(postId: number, reason: string): void {
  getDb().prepare(`UPDATE posts SET kind=NULL, error=NULL, updated_at=${SQL_NOW}
    WHERE id=? AND kind='coupang' AND text='' AND status='draft' AND generation_token IS NULL`).run(postId)
  logWarn('coupang', `쿠팡글 슬롯 #${postId} 을 일반글로 채웁니다: ${reason}`)
  setLastError(reason)
}

/**
 * 예약된 쿠팡글 슬롯을 채운다 (스케줄러).
 * 쿠팡글이 앱의 목적이라 한 번 실패로 일반글로 돌리지 않는다 — lastChance 가 아니면 쿠팡 자리를 지키고
 * retry 를 돌려 다음 주기(5분 뒤)에 다시 고른다 (2026-11-12 #543: 검색어 형식 오류 한 번에 일반글이 됐다).
 * API 키가 없으면 기다려도 소용없어 바로 돌린다.
 * @returns ok 면 쿠팡글을 썼다 (자동 게시 모드면 승인됨, 아니면 승인 큐). retry 면 다음 주기에 다시.
 *   둘 다 아니면 슬롯을 일반글로 돌렸으니 호출한 쪽이 일반글로 채운다.
 */
export async function fillCoupangSlot(slot: PostRow, opts: { lastChance?: boolean } = {}): Promise<{ ok: true } | { ok: false; error: string; retry?: boolean }> {
  if (!coupangReady()) {
    const error = NO_KEY
    demoteSlot(slot.id, error)
    return { ok: false, error }
  }
  const claim = beginGeneration(slot.id, slot.content_revision)
  if (!claim.ok) return { ok: false, error: claim.error }
  try {
    const postAt = slot.scheduled_at ? new Date(slot.scheduled_at) : undefined
    const picked = await withAiContext({ postId: slot.id }, () => pickWithClient({ postAt, subId: subIdFor(slot.id) }))
    const { pick } = picked
    // 일반글과 같이 — 자동 게시 모드면 예약 시각에 올라가고, 아니면 승인 큐로 간다
    const status = getSettings().auto_publish ? 'approved' : 'pending'
    if (!commit(slot.id, claim.token, claim.revision, picked, status)) return { ok: false, error: '쓰는 동안 글이 바뀌어 버렸습니다.' }
    logInfo('coupang', `쿠팡글 #${slot.id}: ${pick.product.title}`, { keyword: pick.keyword, url: pick.url })
    setLastError(null)
    return { ok: true }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    endGeneration(slot.id, claim.token, claim.revision)
    if (opts.lastChance === false) {
      logWarn('coupang', `쿠팡글 슬롯 #${slot.id} 을 채우지 못해 다음 주기에 다시 고릅니다: ${error.slice(0, 200)}`)
      setLastError(error)
      return { ok: false, error, retry: true }
    }
    demoteSlot(slot.id, error)
    return { ok: false, error }
  } finally {
    endGeneration(slot.id, claim.token, claim.revision)
  }
}

/** 쿠팡 메뉴의 수동 생성 — 예약 없이 승인 큐에 넣는다. 승인 큐나 쿠팡 메뉴에서 '바로 게시' 로 올린다. */
export async function createCoupangPost(opts: { keyword?: string; angle?: CoupangAngle } = {}): Promise<{ ok: true; id: number } | { ok: false; error: string }> {
  if (!coupangReady()) return { ok: false, error: NO_KEY }
  try {
    const { pick, photo } = await withAiContext({}, () => pickWithClient({ ...opts, subId: subIdFor() }))
    const id = getDb().transaction(() => {
      const draft = createDraft({ type: 'post', text: pick.text, topic_tag: pick.topicTag ?? null, media_type: 'TEXT', generated_by: 'ai' }, { forceStatus: 'pending' })
      if (!draft.ok) throw new Error(draft.error)
      getDb().prepare("UPDATE posts SET kind='coupang', point=? WHERE id=?").run(`쿠팡 · ${pick.product.title}`.slice(0, 200), draft.id)
      saveProduct(draft.id, pick)
      bindCoupangPhoto(draft.id, photo, pick.product.title)
      return draft.id
    }).immediate()
    logInfo('coupang', `쿠팡글 #${id} (수동): ${pick.product.title}`, { keyword: pick.keyword, url: pick.url })
    setLastError(null)
    return { ok: true, id }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    setLastError(error)
    return { ok: false, error }
  }
}

/** 올리기 전의 쿠팡글을 다른 상품으로 다시 고른다. 다시 승인해야 올라간다. */
export async function repickCoupangPost(postId: number, opts: { keyword?: string } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  const post = getPost(postId)
  if (!post || post.kind !== 'coupang') return { ok: false, error: '쿠팡글을 찾을 수 없습니다.' }
  if (!['pending', 'draft', 'approved', 'failed'].includes(post.status)) return { ok: false, error: '이미 올렸거나 올리는 중인 글은 바꿀 수 없습니다.' }
  if (!coupangReady()) return { ok: false, error: NO_KEY }
  const claim = beginGeneration(postId, post.content_revision)
  if (!claim.ok) return { ok: false, error: claim.error }
  try {
    const picked = await withAiContext({ postId }, () => pickWithClient({ ...opts, subId: subIdFor(postId) }))
    // 사람이 상품을 바꾼 글은 다시 보고 승인한다
    if (!commit(postId, claim.token, claim.revision, picked, 'pending')) return { ok: false, error: '고르는 동안 글이 바뀌었습니다. 다시 확인하세요.' }
    setLastError(null)
    return { ok: true }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    setLastError(error)
    return { ok: false, error }
  } finally {
    endGeneration(postId, claim.token, claim.revision)
  }
}

/**
 * 날짜를 넘겨 못 올린 쿠팡글을 지금 시각·날씨에 맞는 상품으로 다시 골라 승인까지 한다 (자동 게시 모드, stale-refresh).
 * 사람이 고른 게 아니라 자동으로 고친 것이라 다시 승인을 묻지 않는다.
 */
export async function refreshCoupangPost(post: PostRow): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!coupangReady()) return { ok: false, error: NO_KEY }
  const claim = beginGeneration(post.id, post.content_revision)
  if (!claim.ok) return { ok: false, error: claim.error }
  try {
    const picked = await withAiContext({ postId: post.id }, () => pickWithClient({ postAt: new Date(), subId: subIdFor(post.id) }))
    const { pick } = picked
    if (!commit(post.id, claim.token, claim.revision, picked, 'approved')) return { ok: false, error: '고르는 동안 글이 바뀌었습니다.' }
    logInfo('coupang', `쿠팡글 #${post.id} 을 지금에 맞게 다시 골랐습니다: ${pick.product.title}`, { keyword: pick.keyword, url: pick.url })
    setLastError(null)
    return { ok: true }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    setLastError(error)
    return { ok: false, error }
  } finally {
    endGeneration(post.id, claim.token, claim.revision)
  }
}

/**
 * 올라간 쿠팡글에 대가성 문구 + 링크 이어쓰기를 만들어 올린다. 여러 번 불러도 한 번만 만든다.
 * 본글이 올라간 직후(publisher)와 게시 주기마다(놓친 것 복구) 부른다.
 */
export async function ensureCoupangLinks(): Promise<number> {
  const db = getDb()
  const due = db.prepare(`SELECT p.id, p.threads_media_id, c.url, c.extra_url, c.link_note FROM posts p JOIN coupang_posts c ON c.post_id=p.id
    WHERE p.kind='coupang' AND p.status='published' AND p.threads_media_id IS NOT NULL AND p.publication_uncertain=0
      AND c.link_post_id IS NULL AND c.url IS NOT NULL
      AND julianday(p.published_at) >= julianday('now','-2 days')`).all() as { id: number; threads_media_id: string; url: string; extra_url: string | null; link_note: string | null }[]
  if (!due.length) return 0
  const { requestPublish } = await import('@/lib/services/background-work')
  let made = 0
  for (const row of due) {
    const child = db.transaction(() => {
      const still = db.prepare('SELECT link_post_id FROM coupang_posts WHERE post_id=?').get(row.id) as { link_post_id: number | null } | undefined
      if (!still || still.link_post_id !== null) return null
      const draft = createDraft({
        type: 'self_thread', text: linkPostText(row.url, row.extra_url, row.link_note), media_type: 'TEXT', link_attachment: row.url,
        reply_to_threads_id: row.threads_media_id, parent_post_id: row.id, generated_by: null,
      }, { forceStatus: 'approved', immediate: true })
      if (!draft.ok) throw new Error(draft.error)
      db.prepare('UPDATE coupang_posts SET link_post_id=? WHERE post_id=?').run(draft.id, row.id)
      return getPost(draft.id)
    }).immediate()
    if (!child) continue
    requestPublish(child.id, child.content_revision)
    made++
    logInfo('coupang', `쿠팡글 #${row.id} 에 링크 이어쓰기 #${child.id} 를 올립니다`)
  }
  return made
}

/** 잘 읽히는 일반글 밑에 관련 쿠팡 링크 — 하루 1개까지 (related.ts). 게시 주기마다 부른다 */
export async function ensureRelatedLinks(): Promise<number> {
  if (!coupangReady()) return 0
  const { ensureRelatedLink } = await import('./related')
  return ensureRelatedLink(openClient)
}

/* ── 쿠팡 메뉴 화면 ──────────────────────────────────────── */

export type CoupangListItem = {
  id: number
  status: PostRow['status']
  text: string
  scheduledAt: string | null
  publishedAt: string | null
  permalink: string | null
  createdAt: string
  revision: number
  generating: boolean
  publishQueued: boolean
  error: string | null
  publishError: string | null
  keyword: string | null
  angle: CoupangAngle | null
  /** 첫 줄 훅 키 — 예전 글은 null */
  hook: string | null
  title: string | null
  image: string | null
  price: number | null
  rating: number | null
  reviews: number | null
  url: string | null
  reason: string | null
  link: { id: number; status: PostRow['status']; permalink: string | null; error: string | null } | null
}

export function listCoupangPosts(limit = 100): CoupangListItem[] {
  const rows = getDb().prepare(`SELECT p.id, p.status, p.text, p.scheduled_at, p.published_at, p.permalink, p.created_at,
      p.content_revision, p.generation_token, p.publish_requested_at, p.error, p.publish_error,
      c.keyword, c.angle, c.hook, c.title, c.image, c.sales_price, c.rating_average, c.rating_count, c.url, c.reason,
      l.id AS link_id, l.status AS link_status, l.permalink AS link_permalink, COALESCE(l.publish_error, l.error) AS link_error
    FROM posts p LEFT JOIN coupang_posts c ON c.post_id=p.id LEFT JOIN posts l ON l.id=c.link_post_id
    WHERE p.kind='coupang' AND p.type='post' AND p.status<>'rejected'
    ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at) DESC, p.id DESC LIMIT ?`).all(limit) as Record<string, unknown>[]
  return rows.map((r) => ({
    id: r.id as number,
    status: r.status as PostRow['status'],
    text: r.text as string,
    scheduledAt: r.scheduled_at as string | null,
    publishedAt: r.published_at as string | null,
    permalink: r.permalink as string | null,
    createdAt: r.created_at as string,
    revision: r.content_revision as number,
    generating: r.generation_token !== null,
    publishQueued: r.publish_requested_at !== null,
    error: r.error as string | null,
    publishError: r.publish_error as string | null,
    keyword: r.keyword as string | null,
    angle: r.angle as CoupangAngle | null,
    hook: r.hook as string | null,
    title: r.title as string | null,
    image: r.image as string | null,
    price: r.sales_price as number | null,
    rating: r.rating_average as number | null,
    reviews: r.rating_count as number | null,
    url: r.url as string | null,
    reason: r.reason as string | null,
    link: r.link_id ? { id: r.link_id as number, status: r.link_status as PostRow['status'], permalink: r.link_permalink as string | null, error: r.link_error as string | null } : null,
  }))
}

/** 승인 큐 카드가 함께 보여 줄 상품 정보 */
export type CoupangCardInfo = { title: string | null; url: string | null; reason: string | null; price: number | null; reviews: number | null; rating: number | null }

export function coupangInfoFor(postIds: number[]): Map<number, CoupangCardInfo> {
  if (!postIds.length) return new Map()
  const rows = getDb().prepare(`SELECT post_id, title, url, reason, sales_price, rating_count, rating_average FROM coupang_posts
    WHERE post_id IN (${postIds.map(() => '?').join(',')})`).all(...postIds) as
    { post_id: number; title: string | null; url: string | null; reason: string | null; sales_price: number | null; rating_count: number | null; rating_average: number | null }[]
  return new Map(rows.map((r) => [r.post_id, { title: r.title, url: r.url, reason: r.reason, price: r.sales_price, reviews: r.rating_count, rating: r.rating_average }]))
}

/* ── 뒤에서 도는 수동 작업 (상품을 고르고 글을 쓰느라 1분 안팎) ──────── */

type Work = { running: string | null; startedAt: string | null; lastError: string | null; lastMessage: string | null; lastDoneAt: string | null }
const WORK_KEY = '__threadsCoupangWork__'
function work(): Work {
  const g = globalThis as unknown as Record<string, Work | undefined>
  return (g[WORK_KEY] ??= { running: null, startedAt: null, lastError: null, lastMessage: null, lastDoneAt: null })
}

function setLastError(error: string | null): void {
  work().lastError = error
}

export function coupangWork(): Readonly<Work> {
  return { ...work() }
}

/** 하나씩만 돈다. 이미 돌고 있으면 false. */
export function runCoupangWork(label: string, job: () => Promise<{ ok: boolean; error?: string; message?: string }>): boolean {
  const w = work()
  if (w.running) return false
  w.running = label
  w.startedAt = nowIso()
  w.lastMessage = null
  void job()
    .then((r) => { w.lastError = r.ok ? null : (r.error ?? '실패했습니다.'); w.lastMessage = r.ok ? (r.message ?? `${label} 완료`) : null })
    .catch((e) => { w.lastError = e instanceof Error ? e.message : String(e) })
    .finally(() => { w.running = null; w.startedAt = null; w.lastDoneAt = nowIso() })
  return true
}

/* ── 서버를 껐다 켜도 이어서 (2026-11-10) ───────────────────────── */

/** 이어서 할 수 있는 쿠팡 수동 작업 */
export type CoupangTask =
  | { type: 'create'; keyword?: string; angle?: CoupangAngle }
  | { type: 'repick'; postId: number; keyword?: string }
  | { type: 'report' }

const TASK_LABEL = (t: CoupangTask) => t.type === 'create' ? '쿠팡글 만들기' : t.type === 'repick' ? `쿠팡글 #${t.postId} 다른 상품으로` : '쿠팡 실적 받기'

async function runTask(t: CoupangTask): Promise<{ ok: boolean; error?: string; message?: string }> {
  if (t.type === 'create') {
    const r = await createCoupangPost({ keyword: t.keyword, angle: t.angle })
    return r.ok ? { ok: true, message: `쿠팡글 #${r.id} 을 승인 큐에 넣었습니다.` } : { ok: false, error: r.error }
  }
  if (t.type === 'repick') {
    const r = await repickCoupangPost(t.postId, { keyword: t.keyword })
    return r.ok ? { ok: true, message: `쿠팡글 #${t.postId} 의 상품을 바꿨습니다. 승인 큐에서 다시 확인하세요.` } : { ok: false, error: r.error }
  }
  const { fetchCoupangReport } = await import('./report')
  const r = await fetchCoupangReport()
  return r.ok ? { ok: true, message: `쿠팡 실적을 받았습니다 (${r.days}일).` } : { ok: false, error: r.error }
}

/** 쿠팡 수동 작업을 뒤에서 돌린다. 끝날 때까지 DB 에 적어 두어, 서버가 꺼지면 켜질 때 다시 한다 */
export function runCoupangTask(task: CoupangTask): boolean {
  saveResume('coupang-task', task)
  const started = runCoupangWork(TASK_LABEL(task), () => runTask(task).finally(() => clearResume('coupang-task')))
  if (!started) clearResume('coupang-task')
  return started
}

/** 켜질 때 — 꺼지기 전에 돌던 쿠팡 작업을 다시 한다 */
export function resumeCoupangTask(): boolean {
  const task = loadResume<CoupangTask>('coupang-task')
  if (!task) return false
  clearResume('coupang-task')
  const started = runCoupangTask(task)
  if (started) logInfo('coupang', `서버를 다시 켜 '${TASK_LABEL(task)}' 를 이어서 합니다`)
  return started
}
