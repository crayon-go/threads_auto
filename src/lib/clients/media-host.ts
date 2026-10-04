/**
 * 로컬 파일 → Meta 가 가져갈 수 있는 공개 URL 로 바꿔 주는 추상화.
 *
 * 왜 필요한가: Threads 컨테이너 생성은 `image_url`/`video_url` 을 받고, **Meta 서버가
 * 그 URL 을 직접 fetch** 한다. 로컬 파일을 multipart 로 올리는 방법은 API 에 없다.
 *
 * 어댑터 2종
 * - `r2`(기본): Cloudflare R2 업로드 + presigned GET(6h). Mac 이 꺼져 있어도 URL 이 산다.
 * - `tunnel`: 이 앱의 `/api/media/serve` 를 cloudflared quick tunnel 로 외부에 노출.
 *   R2 셋업 전에 "Meta 가 정말 이미지를 가져가는가" 를 먼저 확인하는 용도다.
 *   Mac sleep·터널 종료 시 fetch 가 실패하므로 상시 운영에는 쓰지 않는다.
 *
 * 두 어댑터 모두 URL 을 **추측 불가능하게** 만든다. presigned 는 서명이 붙고,
 * 터널은 HMAC 서명 + 만료를 붙인다 — 터널 URL 이 알려지면 media/ 전체가 열리기 때문이다.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { logInfo, logWarn } from '@/lib/activity-log'
import { deleteObject, isR2Configured, uploadAndSign } from '@/lib/clients/r2'
import { mediaHost, optionalEnv } from '@/lib/env'
import { isInsideMedia, relativeToProject } from '@/lib/media/paths'
import { MediaIntegrityError, verifyPostMedia } from '@/lib/services/media-integrity'
import { getPostMedia, type PostMediaRow } from '@/lib/services/queue'
import { getSetting, setSetting } from '@/lib/settings'

export type HostedMedia = {
  url: string
  /** R2 키. 터널 모드에서는 null. */
  key: string | null
  /** 게시 후 호출 — 업로드한 객체를 지운다. 터널 모드에서는 아무것도 안 한다. */
  cleanup: () => Promise<void>
}

/** 터널 서명 URL 유효 시간. Meta 가 재fetch 할 여유를 두고 6시간(R2 와 동일). */
export const TUNNEL_URL_TTL_SEC = 6 * 60 * 60

/* ── 터널 모드 서명 ─────────────────────────────────────────── */

/**
 * 서명 비밀키. 없으면 만들어 settings 에 저장한다.
 * .env 가 아니라 DB 에 두는 이유: 사용자가 파일을 만질 일을 하나라도 줄인다.
 */
function signingSecret(): string {
  const existing = getSetting('media_signing_secret')
  if (existing) return existing
  const generated = crypto.randomBytes(32).toString('hex')
  setSetting('media_signing_secret', generated)
  return generated
}

/** `media/` 기준 상대 경로 + 만료시각에 서명한다. */
export function signMediaPath(relPath: string, expiresAtSec: number, expectedSha256?: string): string {
  return crypto
    .createHmac('sha256', signingSecret())
    .update(`${relPath}\n${expiresAtSec}${expectedSha256 === undefined ? '' : `\n${expectedSha256}`}`)
    .digest('hex')
    .slice(0, 32)
}

/**
 * 서빙 라우트가 호출하는 검증 함수.
 * @returns 문제가 없으면 null, 있으면 사람이 읽을 수 있는 이유
 */
export function verifyMediaSignature(
  relPath: string,
  expiresAtSec: number,
  signature: string,
  nowSec: number,
  expectedSha256?: string,
): string | null {
  if (!Number.isFinite(expiresAtSec) || expiresAtSec <= nowSec) return '링크가 만료되었습니다.'
  if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) return 'Invalid media hash.'
  const expected = Buffer.from(signMediaPath(relPath, expiresAtSec, expectedSha256), 'hex')
  // 타이밍 공격 방어. 길이가 다르면 timingSafeEqual 이 던지므로 먼저 확인한다.
  if (!/^[a-f0-9]{32}$/.test(signature)) return '서명이 올바르지 않습니다.'
  const supplied = Buffer.from(signature, 'hex')
  if (supplied.byteLength !== expected.byteLength) return '서명이 올바르지 않습니다.'
  const ok = crypto.timingSafeEqual(supplied, expected)
  return ok ? null : '서명이 올바르지 않습니다.'
}

/**
 * 대시보드 안에서 미디어를 미리보기 할 때 쓰는 상대 URL.
 *
 * 서명 없이 `/api/media/thumb?p=...` 같은 라우트를 두지 않는 이유: 터널 모드에서는 앱 전체가
 * 인터넷에 노출되므로, 서명 없는 라우트는 media/ 를 그대로 공개하는 것과 같다.
 *
 * @param maxWidth 썸네일 폭. 원본을 그대로 보내려면 생략한다.
 */
export function mediaPreviewUrl(localPath: string, maxWidth?: number, expectedSha256?: string): string | null {
  if (!isInsideMedia(localPath)) return null
  const relPath = relativeToProject(localPath)
  // 12시간 이상 유효. 정시로 올려 한 시간 안에는 같은 URL 이 나오게 한다 — 다시 그릴 때마다
  // URL 이 바뀌면 브라우저가 캐시를 못 쓰고 모든 이미지를 새로 받아 화면이 깜빡인다.
  const expires = Math.ceil((Date.now() / 1000 + 12 * 60 * 60) / 3600) * 3600
  const qs = new URLSearchParams({ p: relPath, e: String(expires), s: signMediaPath(relPath, expires, expectedSha256) })
  if (expectedSha256 !== undefined) qs.set('h', expectedSha256)
  if (maxWidth) qs.set('w', String(maxWidth))
  return `/api/media/serve?${qs.toString()}`
}

/**
 * 터널 공개 주소. `cloudflared tunnel --url http://localhost:4830` 이 출력하는
 * `https://xxx.trycloudflare.com` 을 .env.local 의 PUBLIC_BASE_URL 에 넣는다.
 */
function tunnelBaseUrl(): string {
  const base = optionalEnv('PUBLIC_BASE_URL')
  if (!base) {
    throw new Error(
      'MEDIA_HOST=tunnel 인데 PUBLIC_BASE_URL 이 없습니다. ' +
        '`cloudflared tunnel --url http://localhost:4830` 이 출력한 https 주소를 .env.local 에 넣어 주세요.',
    )
  }
  return base.replace(/\/+$/, '')
}

/* ── 공용 진입점 ────────────────────────────────────────────── */

/**
 * 로컬 파일 하나를 공개 URL 로 만든다.
 *
 * @param localPath media/ 안의 절대 경로
 * @param keyHint R2 키에 넣을 식별자 (예: 'post-12')
 */
export async function getPublicUrl(localPath: string, keyHint: string, expectedSha256: string): Promise<HostedMedia> {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new MediaIntegrityError('A verified media SHA256 is required for hosting.')
  }
  // 경로 탈출 방어 — DB 값이 오염돼도 media/ 밖 파일이 인터넷에 노출되지 않게 한다
  if (!isInsideMedia(localPath)) {
    throw new Error(`media/ 밖의 파일은 게시할 수 없습니다: ${localPath}`)
  }

  const host = mediaHost()
  if (host === 'tunnel') {
    const relPath = relativeToProject(localPath)
    const expires = Math.floor(Date.now() / 1000) + TUNNEL_URL_TTL_SEC
    const sig = signMediaPath(relPath, expires, expectedSha256)
    const qs = new URLSearchParams({ p: relPath, e: String(expires), s: sig, h: expectedSha256 })
    const url = `${tunnelBaseUrl()}/api/media/serve?${qs.toString()}`
    logInfo('media-host', `터널 URL 발급 ${path.basename(localPath)}`)
    return { url, key: null, cleanup: async () => {} }
  }

  if (!isR2Configured()) {
    throw new Error(
      'R2 설정이 비어 있습니다. docs/SETUP_R2.md 를 따라 .env.local 을 채우거나, ' +
        '임시로 MEDIA_HOST=tunnel 로 검증하세요.',
    )
  }

  // 키에 랜덤을 섞는다 — 파일명만으로 다른 사람 객체를 추측하지 못하게 한다
  const rand = crypto.randomBytes(6).toString('hex')
  const key = `${keyHint}/${rand}-${path.basename(localPath)}`
  const { url } = await uploadAndSign(localPath, key, expectedSha256)
  return { url, key, cleanup: () => deleteObject(key) }
}

/* ── publisher 주입 ────────────────────────────────────────── */

export type ResolvedMedia = { kind: 'image' | 'video'; url: string; altText?: string }

/**
 * 게시물의 미디어 전체를 URL 로 바꾼다. 중간에 실패하면 **이미 올린 것을 되돌린다** —
 * 안 그러면 R2 에 고아 객체가 남는다.
 *
 * @param rows Verified post_media bindings in position order; images require a registered variant.
 */
export async function hostMediaRows(
  postId: number,
  rows: PostMediaRow[],
): Promise<{ urls: ResolvedMedia[]; keys: string[]; cleanup: () => Promise<void> }> {
  rows = rows.map((row) => ({ ...row }))
  await verifyPostMedia(postId)
  if (!isDeepStrictEqual(rows, getPostMedia(postId))) {
    throw new MediaIntegrityError('Post attachments changed before hosting.')
  }
  const hosted: HostedMedia[] = []
  const urls: ResolvedMedia[] = []

  const cleanupAll = async () => {
    await Promise.all(
      hosted.map((h) =>
        h.cleanup().catch((e) => logWarn('media-host', '업로드 정리 실패', { postId, error: e })),
      ),
    )
  }

  try {
    for (const row of rows) {
      if (!row.media_sha256 || (row.kind === 'image' && (!row.variant_id || !row.generated_path))) {
        throw new MediaIntegrityError('Images require a registered final variant and media hash.')
      }
      const source = row.kind === 'image' ? row.generated_path! : row.local_path
      const h = await getPublicUrl(source, `post-${postId}`, row.media_sha256)
      hosted.push(h)
      urls.push({
        kind: row.kind,
        url: h.url,
        altText: row.alt_text ?? undefined,
      })
    }
  } catch (e) {
    await cleanupAll()
    throw e
  }

  return {
    urls,
    keys: hosted.map((h) => h.key).filter((k): k is string => Boolean(k)),
    cleanup: cleanupAll,
  }
}
