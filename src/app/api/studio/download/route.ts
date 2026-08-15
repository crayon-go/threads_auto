/**
 * 선택한 생성 이미지를 내려준다. 1장이면 PNG 그대로, 여러 장이면 ZIP 으로 묶는다.
 *
 * 왜 Server Action 이 아니라 라우트인가: Server Action 은 바이너리 응답에 Content-Disposition
 * 을 붙일 수 없다. 파일 다운로드는 라우트 핸들러의 일이다.
 *
 * 왜 서명을 검증하는가: `MEDIA_HOST=tunnel` 일 때는 이 앱 전체가 인터넷에 노출된다.
 * 서명이 없으면 잡 번호를 1부터 훑어 남의 생성 결과를 받아 갈 수 있다.
 * 서명 대상은 **잡 번호**다 — 선택은 화면에서 그때그때 바뀌지만 언제나 한 잡 안에 있으므로,
 * 페이지를 그릴 때 잡 하나에 대해 한 번만 서명하면 어떤 조합이든 검증할 수 있다.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { logWarn } from '@/lib/activity-log'
import { verifyMediaSignature } from '@/lib/clients/media-host'
import { isInsideMedia } from '@/lib/media/paths'
import { createZip, type ZipEntry } from '@/lib/media/zip'
import { listImages, studioDownloadMessage } from '@/lib/services/studio'

export async function GET(req: Request) {
  const url = new URL(req.url)
  const jobId = Number(url.searchParams.get('job') ?? '0')
  const expires = Number(url.searchParams.get('e') ?? '0')
  const sig = url.searchParams.get('s') ?? ''

  if (!Number.isInteger(jobId) || jobId <= 0) {
    return NextResponse.json({ error: '잡 번호가 올바르지 않습니다.' }, { status: 400 })
  }

  const reason = verifyMediaSignature(
    studioDownloadMessage(jobId),
    expires,
    sig,
    Math.floor(Date.now() / 1000),
  )
  if (reason) {
    logWarn('studio-download', `거부: ${reason}`, { jobId })
    return NextResponse.json({ error: reason }, { status: 403 })
  }

  const wanted = new Set(
    (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  )
  // 서명된 잡에 속한 이미지만 고른다 — ids 를 위조해도 다른 잡은 나가지 않는다
  const rows = listImages(jobId).filter((r) => wanted.size === 0 || wanted.has(r.id))
  if (rows.length === 0) {
    return NextResponse.json({ error: '내려받을 이미지가 없습니다.' }, { status: 404 })
  }

  const entries: ZipEntry[] = []
  for (const row of rows) {
    // DB 값이 오염돼도 media/ 밖 파일이 나가지 않게 한 번 더 본다
    if (!isInsideMedia(row.path)) continue
    const data = await fs.readFile(row.path).catch(() => null)
    if (data) entries.push({ name: path.basename(row.path), data })
  }
  if (entries.length === 0) {
    return NextResponse.json({ error: '파일을 읽을 수 없습니다.' }, { status: 404 })
  }

  if (entries.length === 1) {
    return new NextResponse(new Uint8Array(entries[0].data), {
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(entries[0].data.length),
        'Content-Disposition': fileNameHeader(entries[0].name),
        'Cache-Control': 'no-store',
      },
    })
  }

  const zip = createZip(entries)
  return new NextResponse(new Uint8Array(zip), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(zip.length),
      'Content-Disposition': fileNameHeader(`studio-${jobId}.zip`),
      'Cache-Control': 'no-store',
    },
  })
}

/**
 * 한글 파일명은 헤더에 그대로 넣으면 깨진다 (헤더는 latin-1).
 * RFC 6266 대로 ASCII fallback 과 `filename*` 을 함께 준다.
 */
function fileNameHeader(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]+/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}
