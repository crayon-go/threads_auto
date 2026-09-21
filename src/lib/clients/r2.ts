/**
 * Cloudflare R2 업로드 + presigned GET URL 발급.
 *
 * 왜 presigned URL 인가
 * - Threads 는 image_url/video_url 을 **Meta 쪽에서 직접 fetch** 한다. 그래서 로컬 파일을
 *   그대로 올릴 수 없고 공개적으로 접근 가능한 URL 이 반드시 필요하다.
 * - r2.dev 공개 도메인은 Cloudflare 가 "development only, rate-limited" 로 명시했다.
 *   presigned URL 은 그 경로를 우회하고, 커스텀 도메인도 필요 없고, 링크가 새어도 만료된다.
 * - R2 를 쓰는 결정적 이유: Mac 이 꺼져 있어도 URL 이 살아 있다. 터널 방식은 sleep·네트워크
 *   변경 때 Meta 의 fetch 가 실패해 자동 게시가 조용히 깨진다.
 */
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { logInfo, logWarn } from '@/lib/activity-log'
import { requireEnv } from '@/lib/env'
import { MediaIntegrityError } from '@/lib/services/media-integrity'

/** presigned URL 유효 시간. Meta 가 재fetch 할 여유를 두고 6시간. */
export const PRESIGN_EXPIRES_SEC = 6 * 60 * 60

let client: S3Client | null = null

function s3(): S3Client {
  if (client) return client
  const accountId = requireEnv('R2_ACCOUNT_ID', 'docs/SETUP_R2.md 를 참고하세요.')
  client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
      secretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
    },
  })
  return client
}

function bucket(): string {
  return requireEnv('R2_BUCKET')
}

export function isR2Configured(): boolean {
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET,
  )
}

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
}

function contentType(filePath: string): string {
  return MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 파일을 올리고 presigned GET URL 을 돌려준다.
 *
 * @param key 버킷 내 경로. 게시물 ID 를 넣어 나중에 추적 가능하게 한다.
 */
export async function uploadAndSign(
  filePath: string,
  key: string,
  expectedSha256: string,
): Promise<{ key: string; url: string }> {
  const body = await fs.readFile(filePath)
  if (createHash('sha256').update(body).digest('hex') !== expectedSha256) {
    throw new MediaIntegrityError('Media bytes changed before upload. Generate the caption again.')
  }
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType(filePath),
    }),
  )

  try {
    const url = await getSignedUrl(s3(), new GetObjectCommand({ Bucket: bucket(), Key: key }), {
      expiresIn: PRESIGN_EXPIRES_SEC,
    })
    logInfo('r2', `업로드 완료 ${key}`, { bytes: body.byteLength })
    return { key, url }
  } catch (error) {
    await deleteObject(key)
    throw error
  }
}

/** 게시가 끝난 객체를 지운다. 실패해도 게시에는 영향이 없으므로 경고만 남긴다. */
export async function deleteObject(key: string): Promise<void> {
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }))
    logInfo('r2', `삭제 완료 ${key}`)
  } catch (e) {
    logWarn('r2', `삭제 실패 ${key} — 수동으로 정리해야 할 수 있습니다`, { error: e })
  }
}
