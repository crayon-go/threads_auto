/**
 * 쿠팡글 후킹 이미지 (2026-12-13 사용자): "상품 내용에 기반한 후킹 이미지를 하나 생성해서 본문글과 함께 올리고 댓글에 상품 링크".
 *
 * 상품 대표 사진을 이미지 편집 모델에 넣고, 글을 쓴 AI 가 구상한 장면(picker.ts image_concept)과 이미지 위 문구(image_caption)로
 * 새 장면을 만든다. 상품의 모양·포장은 사진 그대로 두고 배경·연출만 바꾼다 — 상품을 다르게 그리면 기만이 된다.
 * AI 티는 괜찮다 (사용자). 비용도 상관없다 (사용자) — 품질은 high.
 *
 * 결과는 세로 4:5 JPEG 로 media/coupang/ 에 둔다. JPEG 로 다시 저장하며 메타데이터(C2PA 등)는 남기지 않는다.
 * 만들지 못하면 null — 부르는 쪽이 상품 사진 그대로를 붙인다.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { logInfo, logWarn } from '@/lib/activity-log'
import { coupangMediaDir, type PreparedPhoto } from './photo'
import type { CoupangAngle } from './picker'

/** Threads 피드에서 가장 크게 보이는 세로 4:5 (gpt-image 는 양 변이 16의 배수면 받는다) */
export const HOOK_IMAGE_SIZE = '1024x1280'

export type HookImageInput = {
  productPhoto: PreparedPhoto
  title: string
  angle: CoupangAngle
  concept: string
  caption: string | null
}

/** 이미지 모델에 보내는 지시 — 상품은 그대로, 장면과 문구만 */
export function hookImagePrompt(input: Pick<HookImageInput, 'title' | 'angle' | 'concept' | 'caption'>): string {
  return [
    'Create a scroll-stopping social media image (Threads feed, 4:5 portrait) built around the product in the attached photo.',
    `Product: ${input.title}`,
    '',
    'Keep the product exactly as it appears in the photo — same shape, colors, packaging, label layout and proportions. Do not redesign, rename or invent a different product. It must be the clear hero, large and sharp near the center.',
    '',
    `Scene (Korean brief): ${input.concept}`,
    '',
    input.caption
      ? `Text: render exactly this Korean headline once, large, bold and highly legible near the top, with a clean contrasting backing so it reads on a phone: "${input.caption}". Spell it exactly; add no other words, numbers, prices, logos or watermarks.`
      : 'Text: no text, numbers, logos or watermarks anywhere in the image.',
    '',
    'Style: bright, warm, appetizing or cozy lighting like a high-quality Korean lifestyle photo; rich color; shallow depth of field; uncluttered background.',
    'People: no faces. Hands or a back view are fine. Never show a baby\'s face (a tiny hand or foot at most).',
    input.angle === 'deal' ? 'Add a bold red "오늘 특가" sticker or ribbon accent near the product, without any numbers.' : '',
  ].filter(Boolean).join('\n')
}

type Maker = (input: HookImageInput) => Promise<PreparedPhoto | null>

/** 테스트가 이미지 만들기를 바꾼다 */
let maker: Maker = makeHookImageWithModel
export function setHookImageMaker(fn: Maker | null): void {
  maker = fn ?? makeHookImageWithModel
}

export function makeHookImage(input: HookImageInput): Promise<PreparedPhoto | null> {
  return maker(input)
}

async function makeHookImageWithModel(input: HookImageInput): Promise<PreparedPhoto | null> {
  // 이미지 편집 모듈은 실제로 만들 때만 불러온다 — 쿠팡 모듈을 가져오는 스케줄러·테스트가 이미지 처리까지 끌어오지 않게
  const { editImage, isAzureImageConfigured } = await import('@/lib/clients/azure-image')
  const { prepareForImageEdit } = await import('@/lib/media/image-prep')
  if (!isAzureImageConfigured()) return null
  let staging: string | null = null
  try {
    staging = await fs.mkdtemp(path.join(coupangMediaDir(), '.hook-'))
    const prepped = await prepareForImageEdit(input.productPhoto.path, staging)
    const started = Date.now()
    const edited = await editImage({
      imagePath: prepped.path,
      prompt: hookImagePrompt(input),
      outDir: staging,
      outBasename: 'hook',
      size: HOOK_IMAGE_SIZE,
      quality: 'high',
    })
    const jpeg = await sharp(edited.path, { limitInputPixels: 40_000_000 }).flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer()
    const sha256 = createHash('sha256').update(jpeg).digest('hex')
    const file = path.join(coupangMediaDir(), `coupang-hook-${Date.now().toString(36)}-${sha256.slice(0, 10)}.jpg`)
    await fs.writeFile(file, jpeg)
    logInfo('coupang', `후킹 이미지를 만들었습니다 (${Math.round((Date.now() - started) / 1000)}초)`, { title: input.title.slice(0, 60), caption: input.caption })
    return { path: file, sha256, bytes: jpeg.length }
  } catch (error) {
    logWarn('coupang', '후킹 이미지를 만들지 못해 상품 사진을 그대로 붙입니다', { error: error instanceof Error ? error.message : String(error) })
    return null
  } finally {
    if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}
