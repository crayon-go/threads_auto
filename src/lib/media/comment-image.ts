/**
 * 댓글에 단 사진을 답글 초안용 비전 입력으로 받는다.
 *
 * 주소는 Threads 가 준 CDN 주소만 받는다 (https · cdninstagram/fbcdn) — 수집한 값이라도 엉뚱한 곳으로
 * 요청을 보내지 않게. 주소가 만료됐거나 받지 못하면 null 이다. 사진 없이 쓰되 사람이 알 수 있게 표시한다.
 */
import sharp from 'sharp'
import type { ImageInput } from '@/lib/clients/claude'

const MAX_BYTES = 20 * 1024 * 1024
const TIMEOUT_MS = 15_000

export function allowedCommentImageUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase()
    const ok = url.protocol === 'https:' && ['cdninstagram.com', 'fbcdn.net'].some((d) => host === d || host.endsWith(`.${d}`))
    return ok ? url : null
  } catch {
    return null
  }
}

export async function commentImageInput(raw: string | null | undefined): Promise<ImageInput | null> {
  const url = allowedCommentImageUrl(raw)
  if (!url) return null
  try {
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok || Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) return null
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length === 0 || bytes.length > MAX_BYTES) return null
    // 글쓰기용 크기 — 무엇을 찍었는지 알아보는 데는 충분하다
    const jpeg = await sharp(bytes).rotate().resize({ width: 1024, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()
    return { base64: jpeg.toString('base64'), mediaType: 'image/jpeg' }
  } catch {
    return null
  }
}
