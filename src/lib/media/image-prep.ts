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
import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import {
  IMAGE_MAX_ASPECT,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_WIDTH,
  IMAGE_MIN_WIDTH,
  formatBytes,
} from './spec'

export type ImageInfo = { width: number; height: number; format: string; bytes: number }

/** Allows 48 MP phone photos, but caps decoded pixels independently of compressed bytes. */
export const IMAGE_MAX_DECODE_PIXELS = 50_000_000
/** Shared per-process admission for inspection and preparation. */
export const IMAGE_MAX_CONCURRENT_OPERATIONS = 2
/** Waiters retain only paths/options, with no file reads, buffers or native work before admission. */
export const IMAGE_MAX_WAITING_OPERATIONS = 8
/** Deadline for waiting only; active operations must settle before their slots are released. */
export const IMAGE_ADMISSION_WAIT_MS = 30_000
/** Native evaluation timeout per conversion attempt, not an end-to-end deadline. */
export const IMAGE_TRANSFORM_TIMEOUT_SECONDS = 30

const SHARP_INPUT_OPTIONS = { failOn: 'warning', limitInputPixels: IMAGE_MAX_DECODE_PIXELS } as const
let activeImageOperations = 0
const waitingImageOperations: Array<() => void> = []

function imageBusyError(): Error & { code: string } {
  return Object.assign(new Error('이미지 처리 중입니다. 잠시 후 다시 시도해 주세요.'), { code: 'IMAGE_PREP_BUSY' })
}

async function withImageSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeImageOperations >= IMAGE_MAX_CONCURRENT_OPERATIONS) {
    if (waitingImageOperations.length >= IMAGE_MAX_WAITING_OPERATIONS) throw imageBusyError()
    await new Promise<void>((resolve, reject) => {
      const expiresAt = Date.now() + IMAGE_ADMISSION_WAIT_MS
      const admit = () => {
        clearTimeout(timer)
        // A delayed timer callback must not allow expired work to start during slot handoff.
        if (Date.now() >= expiresAt) { reject(imageBusyError()); return }
        activeImageOperations++
        resolve()
      }
      const timer = setTimeout(() => {
        const index = waitingImageOperations.indexOf(admit)
        if (index !== -1) {
          waitingImageOperations.splice(index, 1)
          reject(imageBusyError())
        }
      }, IMAGE_ADMISSION_WAIT_MS)
      waitingImageOperations.push(admit)
    })
  } else {
    activeImageOperations++
  }
  try {
    // Never race work against a timer: native work, writes and cleanup must settle first.
    return await work()
  } finally {
    activeImageOperations--
    while (activeImageOperations < IMAGE_MAX_CONCURRENT_OPERATIONS && waitingImageOperations.length) {
      waitingImageOperations.shift()!()
    }
  }
}

async function inspectImage(bytes: Buffer, forPreparation = false): Promise<{ info: ImageInfo; orientation: number }> {
  const meta = await sharp(bytes, SHARP_INPUT_OPTIONS).metadata()
  if ((meta.pages ?? 1) !== 1) throw new Error('여러 장이 포함된 이미지 파일은 지원하지 않습니다.')
  const { width, height } = meta
  if (!width || !height || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('이미지 크기가 올바르지 않습니다.')
  }
  if (width > IMAGE_MAX_DECODE_PIXELS / height) {
    throw new Error(`이미지는 ${IMAGE_MAX_DECODE_PIXELS.toLocaleString('en-US')} 픽셀 이하여야 합니다.`)
  }
  const orientation = meta.orientation ?? 1
  const swapAxes = orientation >= 5 && orientation <= 8
  const info = {
    width: swapAxes ? height : width,
    height: swapAxes ? width : height,
    format: meta.format ?? 'unknown',
    bytes: bytes.length,
  }
  if (forPreparation) {
    const violation = checkImage(info)
    if (violation) throw new Error(violation)
  }
  // Metadata accepts truncation. stats() decodes every pixel without returning a raw buffer.
  // Sharp 0.35 does not apply timeout() to metadata()/stats(); admission stays held throughout.
  await sharp(bytes, SHARP_INPUT_OPTIONS).stats()
  return { info, orientation }
}

export async function readImageInfo(filePath: string): Promise<ImageInfo> {
  return (await readImageInfoWithDigest(filePath)).info
}

/** Bind identity to the exact decoded buffer, without reading queued paths before admission. */
export async function readImageInfoWithDigest(filePath: string): Promise<{ info: ImageInfo; sha256: string }> {
  return withImageSlot(async () => {
    const bytes = await fs.readFile(filePath)
    const { info } = await inspectImage(bytes)
    return { info, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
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
  /** reencode — 규격에 맞아도 다시 저장한다. 원본을 게시용으로 쓸 때 위치·기기 같은 메타데이터를 지우려고 쓴다 */
  /** phone — AI 변형본을 휴대폰 사진처럼 마감한다 (phoneFinish 참고). reencode 를 포함한다 */
  /** reframe — phone 과 함께, 무작위로 조금 자르고 기울여 원본과 다른 구도로 만든다 (reframeBox 참고) */
  /** tone — phone 과 함께, 사진 전체의 색온도·밝기를 반대쪽으로 아주 조금 옮긴다 (toneShift 참고) */
  opts: { maxWidth?: number; maxBytes?: number; reencode?: boolean; phone?: boolean; reframe?: boolean; tone?: boolean } = {},
): Promise<PreparedImage> {
  const maxWidth = opts.maxWidth ?? IMAGE_MAX_WIDTH
  const maxBytes = opts.maxBytes ?? IMAGE_MAX_BYTES
  if (!Number.isInteger(maxWidth) || maxWidth < IMAGE_MIN_WIDTH || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('이미지 크기나 용량 제한이 올바르지 않습니다.')
  }

  return withImageSlot(async () => {
    const input = await fs.readFile(filePath)
    const { info, orientation } = await inspectImage(input, true)

    const needsResize = info.width > maxWidth
    const needsRecompress = info.bytes > maxBytes
    const isJpegOrPng = info.format === 'jpeg' || info.format === 'png'
    const ext = path.extname(filePath).toLowerCase()
    const correctExtension = info.format === 'jpeg' ? ['.jpg', '.jpeg'].includes(ext) : ext === '.png'

    if (!opts.reencode && !opts.phone && !needsResize && !needsRecompress && isJpegOrPng && correctExtension && orientation === 1) {
      return { path: filePath, created: false, info }
    }

    // 휴대폰 마감은 픽셀을 한 번만 만들고 품질만 바꿔 가며 저장한다
    const phone = opts.phone ? await phoneFinish(input, Math.min(info.width, maxWidth), Math.random, opts.reframe, opts.tone) : null
    // JPEG 로 통일한다 — PNG 는 사진에서 용량이 커서 8MB 를 넘기기 쉽다.
    // sharp 는 withMetadata 없이는 EXIF·XMP·C2PA 를 옮기지 않는다 — 다시 저장하면 메타데이터가 지워진다.
    let output: Buffer | undefined
    for (const quality of phone ? [86, 78, 68, 55] : [90, 75, 60, 45]) {
      const candidate = await (phone
        ? sharp(phone.data, { raw: phone.raw })
        : sharp(input, SHARP_INPUT_OPTIONS)
          .rotate() // EXIF 회전을 실제 픽셀에 반영 (Threads 는 EXIF 를 안 본다)
          .resize({ width: Math.min(info.width, maxWidth), withoutEnlargement: true }))
        .jpeg({ quality, mozjpeg: true })
        .timeout({ seconds: IMAGE_TRANSFORM_TIMEOUT_SECONDS })
        .toBuffer()
      if (candidate.length <= maxBytes) {
        output = candidate
        break
      }
    }

    if (!output) throw new Error(`이미지를 ${formatBytes(maxBytes)} 이하로 줄이지 못했습니다.`)
    const result = (await inspectImage(output, true)).info
    if (result.width > maxWidth || result.bytes > maxBytes) {
      throw new Error('이미지가 크기나 용량 제한을 초과했습니다.')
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
  })
}

/**
 * 원본과 다른 구도로 보이게 하는 자르기·기울이기 범위 (2026-11-17 사용자 결정).
 *
 * 이미지 모델은 "구도·각도를 조금 바꿔라" 를 거의 따르지 않았다 (10장 2차 시험에서 1차와 거의 같았다). 더 세게 시키면
 * 사진 전체를 다시 그려 글자가 뭉개진다. 그래서 구도는 로컬에서 바꾼다 — 비용이 없고 글자를 다시 그리지 않는다.
 * 0.3~0.8° 기울이고(방향 무작위), 기울여 생긴 빈 모서리가 안 보이도록 안쪽만 남긴 뒤, 다시 1~2% 를 무작위 위치에서 잘라 낸다.
 * (2026-11-18 사용자: 1~3°·5~12% 는 심했다 — 기울이면 모서리 때문에 더 잘려서 세로 사진은 최대 18% 가까이 잘렸다.
 *  기울기 때문에 0.7~1.8% 가 더 잘리므로 전체로는 세로·가로 사진 약 1.7~3.8%, 정사각형 약 1.5~3.3%)
 */
export function reframeBox(width: number, height: number, random: () => number = Math.random) {
  const degrees = (0.3 + random() * 0.5) * (random() < 0.5 ? -1 : 1)
  const t = Math.abs(degrees) * Math.PI / 180
  // sharp 는 기울이면 캔버스를 키운다 — 원래 비율의 사각형이 빈 모서리 없이 들어가는 배율
  const rotatedW = Math.ceil(width * Math.cos(t) + height * Math.sin(t))
  const rotatedH = Math.ceil(width * Math.sin(t) + height * Math.cos(t))
  const fit = Math.min(width / (width * Math.cos(t) + height * Math.sin(t)), height / (width * Math.sin(t) + height * Math.cos(t)))
  const zoom = 1 - (0.01 + random() * 0.01)
  const w = Math.max(1, Math.floor(width * fit * zoom))
  const h = Math.max(1, Math.floor(height * fit * zoom))
  // 안전한 안쪽 사각형 안에서 잘라 낼 위치를 무작위로 고른다
  const innerW = Math.floor(width * fit)
  const innerH = Math.floor(height * fit)
  const innerLeft = Math.floor((rotatedW - innerW) / 2)
  const innerTop = Math.floor((rotatedH - innerH) / 2)
  const left = innerLeft + Math.floor(random() * Math.max(0, innerW - w))
  const top = innerTop + Math.floor(random() * Math.max(0, innerH - h))
  return { angle: degrees, extract: { left, top, width: w, height: h } }
}

/**
 * 사진 전체의 톤을 아주 조금 바꾼다 (2026-11-18 사용자: 배경을 못 바꾸는 기내 사진은 톤만 살짝).
 * 평균 색온도와 밝기를 재서 반대쪽으로 옮긴다 — 따뜻하면 조금 덜 따뜻하게, 밝으면 조금 덜 밝게, 어두우면 조금 밝게.
 * 치우침이 없으면 어느 쪽으로든 아주 조금. 색은 1~3%, 밝기는 2~5% 안에서 움직인다.
 * @returns 채널별 곱할 값
 */
export function toneShift(data: Uint8Array | Buffer, channels: number, random: () => number = Math.random) {
  let r = 0, g = 0, b = 0, n = 0
  // 4픽셀마다 하나씩 재도 평균은 충분하다
  for (let i = 0; i < data.length; i += channels * 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n++ }
  r /= n || 1; g /= n || 1; b /= n || 1
  const warmth = (r - b) / 255
  const light = 0.299 * r + 0.587 * g + 0.114 * b
  const k = 0.01 + random() * 0.02
  const warmDir = warmth > 0.03 ? -1 : warmth < -0.03 ? 1 : random() < 0.5 ? -1 : 1
  const bright = 0.02 + random() * 0.03
  const lightDir = light > 150 ? -1 : light < 90 ? 1 : random() < 0.5 ? -0.5 : 0.5
  const scale = 1 + lightDir * bright
  return { r: (1 + warmDir * k) * scale, g: scale, b: (1 - warmDir * k) * scale }
}

/**
 * AI 변형본을 휴대폰으로 찍은 사진처럼 마감한다 (2026-11-17).
 *
 * 왜: gpt-image 결과 PNG 에는 OpenAI 의 C2PA 출처 정보(caBX 청크, "AI 생성")가 들어 있고, 규격 안이면 그대로 R2 에
 * 올라갔다. Meta 는 이 정보를 읽어 'AI 정보' 를 표시한다. 또 결과는 노이즈 하나 없이 매끈하고 채도가 높아 휴대폰 사진과 달랐다.
 * 그래서 다시 저장해 메타데이터를 지우고, 채도를 조금 낮추고, 휴대폰 센서 같은 옅은 밝기 노이즈를 넣는다.
 * 값은 2026-10-05 셀카 실험(채도 0.93, 옅은 노이즈, JPEG)에서 가져와 조금 약하게 잡았다.
 */
export async function phoneFinish(input: Buffer, width: number, random: () => number = Math.random, reframe = false, tone = false) {
  let pipeline = sharp(input, SHARP_INPUT_OPTIONS).rotate()
  if (reframe) {
    const upright = await sharp(input, SHARP_INPUT_OPTIONS).rotate().toBuffer({ resolveWithObject: true })
    const box = reframeBox(upright.info.width, upright.info.height, random)
    // EXIF 회전을 먼저 픽셀에 반영한 버퍼에서 기울이고 잘라 낸다 — 회전으로 생긴 빈 모서리는 잘라 내는 범위 밖이다
    pipeline = sharp(upright.data, SHARP_INPUT_OPTIONS).rotate(box.angle, { background: '#000' }).extract(box.extract)
  }
  const { data, info } = await pipeline
    .resize({ width, withoutEnlargement: true })
    .removeAlpha()
    .modulate({ saturation: 0.94 })
    .raw()
    .timeout({ seconds: IMAGE_TRANSFORM_TIMEOUT_SECONDS })
    .toBuffer({ resolveWithObject: true })
  const channels = info.channels
  if (tone) {
    const t = toneShift(data, channels, random)
    for (let i = 0; i < data.length; i += channels) {
      data[i] = Math.max(0, Math.min(255, Math.round(data[i] * t.r)))
      data[i + 1] = Math.max(0, Math.min(255, Math.round(data[i + 1] * t.g)))
      data[i + 2] = Math.max(0, Math.min(255, Math.round(data[i + 2] * t.b)))
    }
  }
  // 밝기 노이즈 — 픽셀마다 RGB 에 같은 값을 더한다 (색 노이즈는 디지털 티가 난다). 삼각 분포, 대략 ±6
  for (let i = 0; i < data.length; i += channels) {
    const d = Math.round((random() + random() - 1) * 6)
    for (let c = 0; c < 3; c++) data[i + c] = Math.max(0, Math.min(255, data[i + c] + d))
  }
  return { data, raw: { width: info.width, height: info.height, channels } as const }
}

/**
 * gpt-image-2 입력용으로 맞춘다.
 * 문서 기준: PNG/JPG (WEBP 불가), 25MB 이하. 큰 이미지는 비용·시간만 늘어난다.
 */
/**
 * 이미지 편집 API 에 보낼 사진 — 규격에 맞아도 항상 표준 JPEG 로 다시 저장한다 (2026-12-06).
 * 폭이 딱 1440px 이라 그대로 보낸 사진 셋이 "Invalid image file or mode for image 1"(400)로 거절됐다. 셋 다 편집 프로그램이
 * 남긴 APP13(Photoshop)·APP1·APP2 구역이 붙어 있었고, 다시 저장해 보낸 사진은 같은 시각에 성공했다. 다시 저장하면 그 구역이 지워진다.
 */
export async function prepareForImageEdit(
  filePath: string,
  outDir: string,
): Promise<PreparedImage> {
  return prepareImage(filePath, outDir, { maxWidth: 1440, maxBytes: 20 * 1024 * 1024, reencode: true })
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
