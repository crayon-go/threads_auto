/**
 * 서명된 미디어 서빙 라우트. 두 가지 용도를 겸한다.
 *
 * 1. **터널 모드에서 Meta 에게 미디어를 넘긴다** (`MEDIA_HOST=tunnel`).
 *    R2 셋업 전에 "Meta 가 정말 URL 을 가져가는가" 를 확인하는 경로다.
 * 2. **대시보드 미리보기**. `w` 파라미터를 주면 sharp 로 줄여서 보낸다.
 *
 * 서명·만료가 없으면 터널 주소만 알아도 media/ 전체가 열리므로 HMAC 을 반드시 검증한다.
 * `w` 는 서명 대상이 아니다 — 경로를 바꾸지 못하는 파라미터라 위조해도 해가 없고,
 * 서명에 넣으면 폭을 바꿀 때마다 URL 을 다시 발급해야 한다.
 */
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { NextResponse } from 'next/server'
import sharp from 'sharp'
import { logWarn } from '@/lib/activity-log'
import { verifyMediaSignature } from '@/lib/clients/media-host'
import { isInsideMedia } from '@/lib/media/paths'
import { fileDigest } from '@/lib/media/file-hash'
import { cachedThumbnail } from '../../../../lib/media/thumbnail-cache'

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  const relPath = url.searchParams.get('p') ?? ''
  const expires = Number(url.searchParams.get('e') ?? '0')
  const sig = url.searchParams.get('s') ?? ''
  const expectedSha256 = url.searchParams.get('h') ?? undefined

  const reason = verifyMediaSignature(relPath, expires, sig, Math.floor(Date.now() / 1000), expectedSha256)
  if (reason) {
    logWarn('media-serve', `거부: ${reason}`, { relPath })
    return NextResponse.json({ error: reason }, { status: 403 })
  }

  // 서명이 유효해도 경로를 다시 확인한다 — 서명 대상 문자열 자체가 '../' 일 수 있다
  const abs = path.resolve(process.cwd(), relPath)
  if (!isInsideMedia(abs)) {
    return NextResponse.json({ error: '허용되지 않은 경로입니다.' }, { status: 403 })
  }

  const ext = path.extname(abs).toLowerCase()
  const type = MIME[ext] ?? 'application/octet-stream'
  const isVideo = type.startsWith('video/')

  const filePath = await fs.realpath(abs).catch(() => null)
  if (!filePath) {
    return NextResponse.json({ error: '파일을 찾을 수 없습니다.' }, { status: 404 })
  }
  if (!isInsideMedia(filePath)) {
    return NextResponse.json({ error: '허용되지 않은 경로입니다.' }, { status: 403 })
  }
  const stat = await fs.stat(filePath).catch(() => null)
  if (!stat?.isFile()) {
    return NextResponse.json({ error: '파일을 찾을 수 없습니다.' }, { status: 404 })
  }

  // 비디오는 Range 를 지원해야 브라우저(특히 Safari)에서 재생된다
  if (isVideo) {
    // Unlike R2's immutable upload buffer, this digest precedes the existing range read.
    if (expectedSha256 !== undefined && await fileDigest(filePath) !== expectedSha256) {
      return NextResponse.json({ error: 'Media bytes changed.' }, { status: 409 })
    }
    return serveVideo(req, filePath, stat.size, type)
  }

  const width = Number(url.searchParams.get('w') ?? '0')
  let bytes: Buffer
  let outType = type
  try {
    bytes = await fs.readFile(filePath)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (expectedSha256 !== undefined && digest !== expectedSha256) {
      return NextResponse.json({ error: 'Media bytes changed.' }, { status: 409 })
    }
    if (width > 0 && width <= 2048) {
      // 썸네일은 항상 JPEG 로 통일한다 (PNG 원본이 커서 목록이 느려지는 것을 막는다)
      const source = bytes
      bytes = await cachedThumbnail(digest, width, () => sharp(source)
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .jpeg({ quality: 78 })
        .toBuffer())
      outType = 'image/jpeg'
    }
  } catch (e) {
    logWarn('media-serve', '이미지를 읽지 못했습니다', { relPath, error: e })
    return NextResponse.json({ error: '이미지를 읽을 수 없습니다.' }, { status: 500 })
  }

  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      'Content-Type': outType,
      'Content-Length': String(bytes.byteLength),
      // Meta 가 재fetch 할 수 있으므로 짧게 캐시를 허용한다
      'Cache-Control': 'public, max-age=3600',
    },
  })
}

/** Range 요청을 처리한다. 미리보기 재생과 Meta 의 부분 다운로드 모두를 위해 필요하다. */
async function serveVideo(
  req: Request,
  abs: string,
  size: number,
  type: string,
): Promise<NextResponse> {
  const range = req.headers.get('range')
  const common = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  }

  if (!range) {
    const bytes = await fs.readFile(abs)
    return new NextResponse(new Uint8Array(bytes), {
      headers: { ...common, 'Content-Length': String(size) },
    })
  }

  const match = /bytes=(\d*)-(\d*)/.exec(range)
  const start = match?.[1] ? Number(match[1]) : 0
  const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  if (!Number.isFinite(start) || start >= size || start > end) {
    return new NextResponse(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${size}` },
    })
  }

  const handle = await fs.open(abs, 'r')
  try {
    const length = end - start + 1
    const buf = Buffer.alloc(length)
    await handle.read(buf, 0, length, start)
    return new NextResponse(new Uint8Array(buf), {
      status: 206,
      headers: {
        ...common,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(length),
      },
    })
  } finally {
    await handle.close()
  }
}
