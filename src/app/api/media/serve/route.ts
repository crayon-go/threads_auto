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
import path from 'node:path'
import { NextResponse } from 'next/server'
import sharp from 'sharp'
import { logWarn } from '@/lib/activity-log'
import { verifyMediaSignature } from '@/lib/clients/media-host'
import { INBOX_DIR, INBOX_PERSON_DIR, READY_DIR, USED_DIR, isInsideMedia } from '@/lib/media/paths'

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

  const reason = verifyMediaSignature(relPath, expires, sig, Math.floor(Date.now() / 1000))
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

  const resolved = await resolveExisting(abs)
  if (!resolved) {
    return NextResponse.json({ error: '파일을 찾을 수 없습니다.' }, { status: 404 })
  }
  const { path: filePath, size } = resolved

  // 비디오는 Range 를 지원해야 브라우저(특히 Safari)에서 재생된다
  if (isVideo) return serveVideo(req, filePath, size, type)

  const width = Number(url.searchParams.get('w') ?? '0')
  let bytes: Buffer
  let outType = type
  try {
    if (width > 0 && width <= 2048) {
      // 썸네일은 항상 JPEG 로 통일한다 (PNG 원본이 커서 목록이 느려지는 것을 막는다)
      bytes = await sharp(filePath)
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .jpeg({ quality: 78 })
        .toBuffer()
      outType = 'image/jpeg'
    } else {
      bytes = await fs.readFile(filePath)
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

/**
 * 서명된 경로의 파일을 찾는다. 없으면 **media/used 로 아카이브됐는지** 확인한다.
 *
 * 왜 필요한가: 게시가 성공하면 publisher 가 원본을 곧바로 `media/used` 로 옮긴다
 * (1회 사용 정책). 그런데 터널 모드에서 Meta 에게 넘긴 URL 은 `media/inbox/...` 를
 * 가리키고 있어서, 아카이브되는 순간 그 URL 이 404 가 된다. R2 경로는 게시 후 10분간
 * 객체를 남겨 Meta 의 재fetch 를 견디는데, 터널 경로만 그 보장을 잃으면
 * "R2 에서는 되고 터널에서만 실패" 하는 진단 어려운 차이가 생긴다.
 * 대시보드 미리보기도 같은 이유로 아카이브 직후 깨진다.
 *
 * 보안: 서명은 여전히 "어떤 파일이 허가됐는가" 를 결정한다. 여기서 넓히는 것은
 * 같은 파일의 **위치**뿐이고, 후보는 media/used 안의 같은 파일명 하나로 제한한다.
 */
async function resolveExisting(abs: string): Promise<{ path: string; size: number } | null> {
  const direct = await fs.stat(abs).catch(() => null)
  if (direct?.isFile()) return { path: abs, size: direct.size }

  // inbox·ready 에서 사라진 파일만 used 를 뒤진다 (generated 등 다른 경로는 옮기지 않는다).
  // ready 를 넣는 이유: 검사를 통과한 사진은 media/ready 에서 게시되고 곧 used 로 옮겨진다.
  const dir = path.dirname(abs)
  if (dir !== INBOX_DIR && dir !== INBOX_PERSON_DIR && dir !== READY_DIR) return null
  const archived = path.join(USED_DIR, path.basename(abs))
  const stat = await fs.stat(archived).catch(() => null)
  return stat?.isFile() ? { path: archived, size: stat.size } : null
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
