/**
 * sharp 로 이미지를 Threads 스펙에 맞춘다.
 *
 * 왜 필요한가: 폰 사진은 보통 폭 3000px 이 넘고 10MB 를 넘기도 한다. 그대로 올리면
 * 컨테이너 생성 후 30초를 기다린 다음에야 실패를 알게 된다. 업로드 전에 맞춰 놓는다.
 *
 * gpt-image-2 입력 준비에도 같은 함수를 쓴다 (WEBP 미지원 + 25MB 제한이 있으므로).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { logInfo, logWarn } from '@/lib/activity-log'
import {
  IMAGE_MAX_ASPECT,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_WIDTH,
  IMAGE_MIN_WIDTH,
  formatBytes,
} from './spec'

export type ImageInfo = { width: number; height: number; format: string; bytes: number }

export async function readImageInfo(filePath: string): Promise<ImageInfo> {
  const [meta, stat] = await Promise.all([sharp(filePath).metadata(), fs.stat(filePath)])
  if (!meta.width || !meta.height) {
    throw new Error(`이미지 크기를 읽을 수 없습니다: ${path.basename(filePath)}`)
  }
  return {
    width: meta.width,
    height: meta.height,
    format: meta.format ?? 'unknown',
    bytes: stat.size,
  }
}

/**
 * 스펙 위반 여부. 리사이즈로 고칠 수 없는 것만 에러로 돌려준다.
 * 종횡비는 자르지 않으면 못 고치므로(구도를 망치므로) 사람에게 알린다.
 */
export function checkImage(info: ImageInfo): string | null {
  const longer = Math.max(info.width, info.height)
  const shorter = Math.min(info.width, info.height)
  if (shorter === 0) return '이미지 크기가 0입니다.'
  if (longer / shorter > IMAGE_MAX_ASPECT) {
    return `종횡비가 ${(longer / shorter).toFixed(1)}:1 로 Threads 한도(10:1)를 넘습니다. 잘라서 다시 넣어 주세요.`
  }
  if (info.width < IMAGE_MIN_WIDTH && info.height < IMAGE_MIN_WIDTH) {
    return `이미지가 너무 작습니다 (${info.width}×${info.height}). 폭 ${IMAGE_MIN_WIDTH}px 이상이 필요합니다.`
  }
  return null
}

export type PreparedImage = {
  /** 게시에 쓸 파일 경로. 손댈 필요가 없었으면 입력 경로와 같다. */
  path: string
  /** 새 파일을 만들었는지 — 호출자가 임시 파일 정리를 판단한다 */
  created: boolean
  info: ImageInfo
}

/**
 * 폭과 용량을 스펙 안으로 맞춘다. 이미 맞으면 원본을 그대로 쓴다(무손실).
 *
 * @param outDir 변환이 필요할 때 결과를 저장할 디렉토리
 */
export async function prepareImage(
  filePath: string,
  outDir: string,
  opts: { maxWidth?: number; maxBytes?: number } = {},
): Promise<PreparedImage> {
  const maxWidth = opts.maxWidth ?? IMAGE_MAX_WIDTH
  const maxBytes = opts.maxBytes ?? IMAGE_MAX_BYTES

  const info = await readImageInfo(filePath)
  const violation = checkImage(info)
  if (violation) throw new Error(violation)

  const needsResize = info.width > maxWidth
  const needsRecompress = info.bytes > maxBytes
  const isJpegOrPng = info.format === 'jpeg' || info.format === 'png'

  if (!needsResize && !needsRecompress && isJpegOrPng) {
    return { path: filePath, created: false, info }
  }

  await fs.mkdir(outDir, { recursive: true })
  const base = path.basename(filePath, path.extname(filePath))
  const outPath = path.join(outDir, `${base}-fit.jpg`)

  // JPEG 로 통일한다 — PNG 는 사진에서 용량이 커서 8MB 를 넘기기 쉽다.
  let quality = 90
  let result: ImageInfo | null = null
  for (let attempt = 0; attempt < 4; attempt++) {
    await sharp(filePath)
      .rotate() // EXIF 회전을 실제 픽셀에 반영 (Threads 는 EXIF 를 안 본다)
      .resize({ width: Math.min(info.width, maxWidth), withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toFile(outPath)

    result = await readImageInfo(outPath)
    if (result.bytes <= maxBytes) break
    quality -= 15
    if (quality < 45) break
  }

  if (!result) throw new Error('이미지 변환에 실패했습니다.')
  if (result.bytes > maxBytes) {
    logWarn('media', `이미지를 ${formatBytes(maxBytes)} 이하로 줄이지 못했습니다`, {
      file: path.basename(filePath),
      bytes: result.bytes,
    })
  }

  logInfo('media', `이미지를 Threads 스펙에 맞췄습니다`, {
    file: path.basename(filePath),
    from: `${info.width}×${info.height} ${formatBytes(info.bytes)}`,
    to: `${result.width}×${result.height} ${formatBytes(result.bytes)}`,
  })

  return { path: outPath, created: true, info: result }
}

/**
 * gpt-image-2 입력용으로 맞춘다.
 * 문서 기준: PNG/JPG (WEBP 불가), 25MB 이하. 큰 이미지는 비용·시간만 늘어난다.
 */
export async function prepareForImageEdit(
  filePath: string,
  outDir: string,
): Promise<PreparedImage> {
  return prepareImage(filePath, outDir, { maxWidth: 1440, maxBytes: 20 * 1024 * 1024 })
}

/**
 * gpt-image-2 는 양 변이 16의 배수인 임의 해상도를 받는다.
 * 원본 비율을 유지하면서 가장 가까운 유효 크기를 계산한다.
 */
export function nearestValidEditSize(width: number, height: number): string {
  const MAX_LONG = 3840
  const scale = Math.min(1, MAX_LONG / Math.max(width, height))
  const round16 = (n: number) => Math.max(256, Math.round((n * scale) / 16) * 16)
  return `${round16(width)}x${round16(height)}`
}
