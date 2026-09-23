import fs from 'node:fs/promises'
import path from 'node:path'
import { getDb } from '@/lib/db'
import { fileDigest } from '../media/file-hash'
import { checkImage, readImageInfoWithDigest } from '../media/image-prep'
import { isInsideMedia } from '../media/paths'
import { IMAGE_MAX_BYTES, IMAGE_MAX_WIDTH, VIDEO_MAX_BYTES, detectKind } from '../media/spec'
import { mediaBindingError } from './media-bindings'
import { getPostMedia } from './queue'

export class MediaIntegrityError extends Error {
  constructor(message: string, readonly code: 'invalid' | 'variant-missing' | 'busy' = 'invalid') {
    super(message)
    this.name = 'MediaIntegrityError'
  }
}

export type MediaSnapshot = {
  assetId: number
  variantId: number | null
  sourcePath: string
  sourceHash: string
  mediaPath: string
  mediaHash: string
  kind: 'image' | 'video'
}

type Asset = {
  id: number; path: string; kind: 'image' | 'video'; source_sha256: string | null
  active_variant_id: number | null; status: string; used_by_post_id: number | null
  deleted_at: string | null; screen_state: string
}
type Variant = { id: number; asset_id: number; source_sha256: string; sha256: string; path: string }

function assetFor(id: number): Asset {
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(id) as Asset | undefined
  if (!asset || asset.deleted_at || !['inbox', 'reserved'].includes(asset.status) ||
      !['passed', 'skipped'].includes(asset.screen_state)) {
    throw new MediaIntegrityError('사용할 수 없거나 검사를 통과하지 않은 첨부입니다. 사진이나 영상을 다시 선택해 주세요.')
  }
  return asset
}

async function checkedPath(filePath: string): Promise<void> {
  if (!isInsideMedia(filePath) || !isInsideMedia(await fs.realpath(filePath)) ||
      !(await fs.stat(filePath)).isFile()) {
    throw new MediaIntegrityError('첨부 파일이 미디어 보관 폴더에 없습니다. 사진이나 영상을 다시 선택해 주세요.')
  }
}

/** Synchronous counterpart used inside the content transaction after byte verification. */
export function assertMediaSnapshotCurrent(snapshot: MediaSnapshot, postId?: number, requireActive = false): void {
  const asset = assetFor(snapshot.assetId)
  if (asset.path !== snapshot.sourcePath || asset.source_sha256 !== snapshot.sourceHash ||
      asset.kind !== snapshot.kind || (postId !== undefined &&
        (asset.status !== 'reserved' || asset.used_by_post_id !== postId))) {
    throw new MediaIntegrityError('원본이나 첨부 배정이 변경됐습니다. 사진이나 영상을 확인하고 본문을 다시 생성해 주세요.')
  }
  if (snapshot.kind === 'image') {
    const variant = getDb().prepare('SELECT * FROM media_variants WHERE id=?').get(snapshot.variantId) as Variant | undefined
    if (!variant || variant.asset_id !== asset.id || variant.source_sha256 !== snapshot.sourceHash ||
        variant.sha256 !== snapshot.mediaHash || variant.path !== snapshot.mediaPath ||
        (requireActive && asset.active_variant_id !== snapshot.variantId)) {
      throw new MediaIntegrityError('선택한 최종 사진이 변경됐습니다. 사진을 확인하고 본문을 다시 생성해 주세요.')
    }
  } else if (snapshot.variantId !== null || snapshot.mediaPath !== snapshot.sourcePath ||
      snapshot.mediaHash !== snapshot.sourceHash) {
    throw new MediaIntegrityError('영상 첨부 정보가 올바르지 않습니다. 영상을 다시 선택해 주세요.')
  }
}

export async function verifyMediaSnapshot(snapshot: MediaSnapshot, postId?: number, requireActive = false): Promise<void> {
  try {
    assertMediaSnapshotCurrent(snapshot, postId, requireActive)
    await checkedPath(snapshot.sourcePath)
    if (snapshot.mediaPath !== snapshot.sourcePath) await checkedPath(snapshot.mediaPath)
    if (await fileDigest(snapshot.sourcePath) !== snapshot.sourceHash ||
        (snapshot.mediaPath !== snapshot.sourcePath && await fileDigest(snapshot.mediaPath) !== snapshot.mediaHash)) {
      throw new MediaIntegrityError('첨부 파일 내용이 변경됐습니다. 최종 사진이나 영상을 확인하고 본문을 다시 생성해 주세요.')
    }
    if (snapshot.kind === 'image') {
      const stat = await fs.stat(snapshot.mediaPath)
      if (stat.size <= 0 || stat.size > IMAGE_MAX_BYTES) {
        throw new MediaIntegrityError('최종 사진은 비어 있지 않은 8MB 이하 파일이어야 합니다.')
      }
      const { info, sha256 } = await readImageInfoWithDigest(snapshot.mediaPath)
      if (sha256 !== snapshot.mediaHash) {
        throw new MediaIntegrityError('첨부 파일 내용이 변경됐습니다. 최종 사진이나 영상을 확인하고 본문을 다시 생성해 주세요.')
      }
      const violation = checkImage(info)
      if (violation || !['jpeg', 'png'].includes(info.format) || info.bytes <= 0 ||
          info.bytes > IMAGE_MAX_BYTES || info.width > IMAGE_MAX_WIDTH) {
        throw new MediaIntegrityError(violation ?? '최종 사진은 JPEG 또는 PNG 형식, 너비 1440px 이하, 용량 8MB 이하여야 합니다.')
      }
      const extension = path.extname(snapshot.mediaPath).toLowerCase()
      if (!(info.format === 'jpeg' ? ['.jpg', '.jpeg'] : ['.png']).includes(extension)) {
        throw new MediaIntegrityError('최종 사진의 확장자와 실제 형식이 다릅니다. 올바른 형식으로 변형을 다시 준비해 주세요.')
      }
    } else {
      const stat = await fs.stat(snapshot.mediaPath)
      if (detectKind(snapshot.mediaPath) !== 'video' || stat.size <= 0 || stat.size > VIDEO_MAX_BYTES) {
        throw new MediaIntegrityError('영상은 비어 있지 않은 MP4 또는 MOV 파일이며 용량이 1GB 이하여야 합니다.')
      }
    }
    if (await fileDigest(snapshot.sourcePath) !== snapshot.sourceHash ||
        (snapshot.mediaPath !== snapshot.sourcePath && await fileDigest(snapshot.mediaPath) !== snapshot.mediaHash)) {
      throw new MediaIntegrityError('확인 중 원본이나 최종 파일이 변경됐습니다. 첨부를 확인하고 본문을 다시 생성해 주세요.')
    }
    assertMediaSnapshotCurrent(snapshot, postId, requireActive)
  } catch (error) {
    if (error instanceof MediaIntegrityError) throw error
    if (error instanceof Error && 'code' in error && error.code === 'IMAGE_PREP_BUSY') {
      throw new MediaIntegrityError(error.message, 'busy')
    }
    throw new MediaIntegrityError('첨부 파일을 읽거나 확인할 수 없습니다. 파일이 손상되거나 삭제되지 않았는지 확인해 주세요.')
  }
}

export async function captureAssetSnapshot(assetId: number): Promise<MediaSnapshot> {
  try {
    const asset = assetFor(assetId)
    await checkedPath(asset.path)
    const sourceHash = await fileDigest(asset.path)
    if (asset.source_sha256 === null) {
      // Only explicit capture may initialize legacy source identity, with unchanged ownership/state.
      getDb().prepare(`UPDATE media_assets SET source_sha256=? WHERE id=? AND source_sha256 IS NULL
        AND path=? AND status=? AND used_by_post_id IS ? AND screen_state=? AND deleted_at IS NULL`)
        .run(sourceHash, asset.id, asset.path, asset.status, asset.used_by_post_id, asset.screen_state)
    }
    if (assetFor(assetId).source_sha256 !== sourceHash) {
      throw new MediaIntegrityError('원본 파일 내용이 변경됐습니다. 원본을 다시 등록하고 변형을 준비해 주세요.')
    }
    let variant: Variant | undefined
    if (asset.kind === 'image') {
      variant = getDb().prepare('SELECT * FROM media_variants WHERE id=?').get(asset.active_variant_id) as Variant | undefined
      if (!variant) throw new MediaIntegrityError('최종 변형 사진이 아직 없습니다. 변형을 준비한 뒤 본문을 다시 생성해 주세요.', 'variant-missing')
    }
    const snapshot: MediaSnapshot = {
      assetId, variantId: variant?.id ?? null, sourcePath: asset.path, sourceHash,
      mediaPath: variant?.path ?? asset.path, mediaHash: variant?.sha256 ?? sourceHash, kind: asset.kind,
    }
    await verifyMediaSnapshot(snapshot, undefined, true)
    const current = assetFor(assetId)
    if (current.status !== asset.status || current.used_by_post_id !== asset.used_by_post_id) {
      throw new MediaIntegrityError('확인 중 첨부 배정이 변경됐습니다. 사진이나 영상을 다시 선택해 주세요.')
    }
    return snapshot
  } catch (error) {
    if (error instanceof MediaIntegrityError) throw error
    throw new MediaIntegrityError('첨부 파일을 준비할 수 없습니다. 원본과 최종 파일을 확인한 뒤 다시 시도해 주세요.')
  }
}

/** Read-only: callers decide whether/how to demote a post after failure. */
export async function verifyPostMedia(postId: number, opts: { allowAvailable?: boolean } = {}): Promise<void> {
  const error = mediaBindingError(postId, opts.allowAvailable)
  if (error) throw new MediaIntegrityError(error)
  const rows = getPostMedia(postId)
  const snapshots: MediaSnapshot[] = rows.map((row) => ({
    assetId: row.asset_id!, variantId: row.variant_id, sourcePath: row.local_path,
    sourceHash: row.source_sha256!, mediaPath: row.generated_path ?? row.local_path,
    mediaHash: row.media_sha256!, kind: row.kind,
  }))
  for (const snapshot of snapshots) await verifyMediaSnapshot(snapshot, opts.allowAvailable ? undefined : postId)
  if (JSON.stringify(getPostMedia(postId)) !== JSON.stringify(rows)) {
    throw new MediaIntegrityError('확인 중 글의 첨부가 변경됐습니다. 첨부를 확인하고 다시 시도해 주세요.')
  }
  const finalError = mediaBindingError(postId, opts.allowAvailable)
  if (finalError) throw new MediaIntegrityError(finalError)
  snapshots.forEach((snapshot) => assertMediaSnapshotCurrent(snapshot, opts.allowAvailable ? undefined : postId))
}
