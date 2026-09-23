/**
 * 선택한 생성 이미지를 내려준다. 1장이면 JPEG/PNG 그대로, 여러 장이면 ZIP 으로 묶는다.
 *
 * 왜 Server Action 이 아니라 라우트인가: Server Action 은 바이너리 응답에 Content-Disposition
 * 을 붙일 수 없다. 파일 다운로드는 라우트 핸들러의 일이다.
 *
 * 왜 서명을 검증하는가: `MEDIA_HOST=tunnel` 일 때는 이 앱 전체가 인터넷에 노출된다.
 * 서명이 없으면 잡 번호를 1부터 훑어 남의 생성 결과를 받아 갈 수 있다.
 * 서명 대상은 **잡 번호**다 — 선택은 화면에서 그때그때 바뀌지만 언제나 한 잡 안에 있으므로,
 * 페이지를 그릴 때 잡 하나에 대해 한 번만 서명하면 어떤 조합이든 검증할 수 있다.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { logWarn } from '@/lib/activity-log'
import { verifyMediaSignature } from '@/lib/clients/media-host'
import { STUDIO_DIR } from '@/lib/media/paths'
import { IMAGE_MAX_BYTES } from '@/lib/media/spec'
import { createZip, type ZipEntry } from '@/lib/media/zip'
import { listImages, MAX_COUNT, studioDownloadMessage } from '@/lib/services/studio'

const insideStudio = (file: string) => path.resolve(file).startsWith(path.resolve(STUDIO_DIR) + path.sep)
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')

function downloadError(error: string, status: number, imageId?: number) {
  return NextResponse.json({ error, ...(imageId === undefined ? {} : { imageId }) }, {
    status, headers: { 'Cache-Control': 'no-store' },
  })
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  const jobId = Number(url.searchParams.get('job') ?? '0')
  const expires = Number(url.searchParams.get('e') ?? '0')
  const sig = url.searchParams.get('s') ?? ''

  if (!Number.isSafeInteger(jobId) || jobId <= 0) {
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

  const ids = url.searchParams.get('ids')
  const selected = ids === null || ids === '' ? [] : ids.split(',').map((s) => Number(s.trim()))
  if (selected.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    return downloadError('이미지 선택이 올바르지 않습니다.', 400)
  }
  const wanted = new Set(selected)
  if (wanted.size > MAX_COUNT) return downloadError('선택한 이미지 수가 제한을 초과했습니다.', 413)
  // 서명된 잡에 속한 이미지만 고른다 — ids 를 위조해도 다른 잡은 나가지 않는다
  const rows = listImages(jobId).filter((r) => r.job_id === jobId && (wanted.size === 0 || wanted.has(r.id)))
  if (wanted.size && rows.length !== wanted.size) {
    return downloadError('선택한 이미지 중 이 잡에서 내려받을 수 없는 이미지가 있습니다.', 404)
  }
  if (rows.length === 0) {
    return NextResponse.json({ error: '내려받을 이미지가 없습니다.' }, { status: 404 })
  }

  if (rows.length > MAX_COUNT) return downloadError('선택한 이미지 수가 제한을 초과했습니다.', 413)

  // Preflight the entire selection before allocating any image buffers.
  const files = []
  let totalBytes = 0
  for (const row of rows) {
    if (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) {
      return downloadError('저장된 해시가 없거나 올바르지 않아 기존 파일의 동일성을 검증할 수 없습니다. 파일과 이력을 수동으로 확인해 주세요.', 409, row.id)
    }
    if (!insideStudio(row.path)) return downloadError('이미지 경로가 스튜디오 폴더 밖에 있습니다.', 403, row.id)
    try {
      const real = await fs.realpath(row.path)
      if (!insideStudio(real)) return downloadError('이미지 링크가 스튜디오 폴더 밖을 가리킵니다.', 403, row.id)
      const stat = await fs.stat(real)
      if (!stat.isFile()) return downloadError('이미지가 일반 파일이 아닙니다.', 409, row.id)
      if (!Number.isSafeInteger(stat.size) || stat.size <= 0 || stat.size > IMAGE_MAX_BYTES) {
        return downloadError('이미지가 비어 있거나 허용 용량을 초과했습니다.', 413, row.id)
      }
      totalBytes += stat.size
      if (totalBytes > IMAGE_MAX_BYTES * MAX_COUNT) {
        return downloadError('선택한 이미지의 총용량이 다운로드 제한을 초과했습니다.', 413)
      }
      files.push({ row, real, stat })
    } catch {
      return downloadError('선택한 이미지가 없거나 읽을 수 없어 전체 다운로드를 중단했습니다.', 404, row.id)
    }
  }

  const entries: (ZipEntry & { type: string })[] = []
  for (const { row, real, stat } of files) {
    try {
      // Pin the read to one file; refuse a swapped symlink and never block on a FIFO.
      const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const opened = await handle.stat()
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
          return downloadError('다운로드 중 이미지 파일이 변경되었습니다.', 409, row.id)
        }
        // A fixed-size read plus one sentinel byte bounds allocation even if the file grows.
        const buffer = Buffer.alloc(stat.size + 1)
        let length = 0
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
          if (bytesRead === 0) break
          length += bytesRead
        }
        const after = await handle.stat()
        const currentReal = await fs.realpath(row.path)
        if (!insideStudio(currentReal)) return downloadError('이미지 링크가 스튜디오 폴더 밖을 가리킵니다.', 403, row.id)
        const current = await fs.stat(currentReal)
        if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== opened.mtimeMs ||
            after.ctimeMs !== opened.ctimeMs || currentReal !== real || !current.isFile() ||
            current.dev !== opened.dev || current.ino !== opened.ino) {
          return downloadError('다운로드 중 이미지 파일이 변경되었습니다.', 409, row.id)
        }
        const data = buffer.subarray(0, length)
        if (createHash('sha256').update(data).digest('hex') !== row.sha256) {
          return downloadError('이미지 내용이 저장된 해시와 일치하지 않습니다.', 409, row.id)
        }
        const type = data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) ? 'image/png'
          : data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'image/jpeg' : null
        if (!type) return downloadError('이미지가 JPEG 또는 PNG 형식이 아닙니다.', 409, row.id)
        entries.push({ name: path.basename(row.path), data, type })
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        return downloadError('다운로드 중 이미지 파일이 변경되었습니다.', 409, row.id)
      }
      return downloadError('선택한 이미지가 없거나 읽을 수 없어 전체 다운로드를 중단했습니다.', 404, row.id)
    }
  }

  if (entries.length === 1) {
    return new NextResponse(new Uint8Array(entries[0].data), {
      headers: {
        'Content-Type': entries[0].type,
        'Content-Length': String(entries[0].data.length),
        'Content-Disposition': fileNameHeader(entries[0].name),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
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
      'X-Content-Type-Options': 'nosniff',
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
