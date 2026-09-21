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
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import {
  IMAGE_MAX_ASPECT,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_WIDTH,
  IMAGE_MIN_WIDTH,
  formatBytes,
} from './spec'

export type ImageInfo = { width: number; height: number; format: string; bytes: number }

async function inspectImage(bytes: Buffer): Promise<{ info: ImageInfo; orientation: number }> {
  const meta = await sharp(bytes, { failOn: 'warning' }).metadata()
  if ((meta.pages ?? 1) !== 1) throw new Error('여러 장이 포함된 이미지 파일은 지원하지 않습니다.')
  // Metadata alone accepts truncated images. Decode every pixel and apply EXIF first.
  const decoded = await sharp(bytes, { failOn: 'warning' }).rotate().raw().toBuffer({ resolveWithObject: true })
  return {
    info: {
      width: decoded.info.width,
      height: decoded.info.height,
      format: meta.format ?? 'unknown',
      bytes: bytes.length,
    },
    orientation: meta.orientation ?? 1,
  }
}

export async function readImageInfo(filePath: string): Promise<ImageInfo> {
  return (await inspectImage(await fs.readFile(filePath))).info
}

/**
 * 스펙 위반 여부. 리사이즈로 고칠 수 없는 것만 에러로 돌려준다.
 * 종횡비는 자르지 않으면 못 고치므로(구도를 망치므로) 사람에게 알린다.
 */
export function checkImage(info: ImageInfo): string | null {
  const longer = Math.max(info.width, info.height)
  const shorter = Math.min(info.width, info.height)
  if (!Number.isFinite(longer) || !Number.isFinite(shorter) || shorter <= 0) return '이미지 크기가 올바르지 않습니다.'
  if (longer / shorter > IMAGE_MAX_ASPECT) {
    return `종횡비가 ${(longer / shorter).toFixed(1)}:1 로 Threads 한도(10:1)를 넘습니다. 잘라서 다시 넣어 주세요.`
  }
  if (info.width < IMAGE_MIN_WIDTH) {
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
  if (!Number.isInteger(maxWidth) || maxWidth < IMAGE_MIN_WIDTH || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('이미지 크기나 용량 제한이 올바르지 않습니다.')
  }

  const input = await fs.readFile(filePath)
  const { info, orientation } = await inspectImage(input)
  const violation = checkImage(info)
  if (violation) throw new Error(violation)

  const needsResize = info.width > maxWidth
  const needsRecompress = info.bytes > maxBytes
  const isJpegOrPng = info.format === 'jpeg' || info.format === 'png'
  const ext = path.extname(filePath).toLowerCase()
  const correctExtension = info.format === 'jpeg' ? ['.jpg', '.jpeg'].includes(ext) : ext === '.png'

  if (!needsResize && !needsRecompress && isJpegOrPng && correctExtension && orientation === 1) {
    return { path: filePath, created: false, info }
  }

  // JPEG 로 통일한다 — PNG 는 사진에서 용량이 커서 8MB 를 넘기기 쉽다.
  let output: Buffer | undefined
  for (const quality of [90, 75, 60, 45]) {
    const candidate = await sharp(input, { failOn: 'warning' })
      .rotate() // EXIF 회전을 실제 픽셀에 반영 (Threads 는 EXIF 를 안 본다)
      .resize({ width: Math.min(info.width, maxWidth), withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer()
    if (candidate.length <= maxBytes) {
      output = candidate
      break
    }
  }

  if (!output) throw new Error(`이미지를 ${formatBytes(maxBytes)} 이하로 줄이지 못했습니다.`)
  const result = (await inspectImage(output)).info
  const resultViolation = checkImage(result)
  if (resultViolation || result.width > maxWidth || result.bytes > maxBytes) {
    throw new Error(resultViolation ?? '이미지가 크기나 용량 제한을 초과했습니다.')
  }

  await fs.mkdir(outDir, { recursive: true })
  const outPath = path.join(outDir, `fit-${randomUUID()}.jpg`)
  try {
    await fs.writeFile(outPath, output, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await fs.unlink(outPath).catch(() => {})
    throw error
  }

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
