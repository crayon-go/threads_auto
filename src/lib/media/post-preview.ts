/**
 * 게시물에 붙은 미디어를 화면에서 볼 수 있는 서명 URL 로 바꾼다.
 *
 * 첨부에 기록된 파일을 보여 준다. 사진 원본은 참고용이며, 변형 경로만 있다고
 * 게시 가능한 것은 아니다. 실제 파일 검증은 생성·승인·게시 단계에서 맡는다.
 */
import path from 'node:path'
import { mediaPreviewUrl } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { screenFlagLabels, type ScreenState } from '@/lib/services/media-screener'
import { getPostMediaMany, type PostMediaRow } from '@/lib/services/queue'

export type PostMediaView = {
  id: number
  kind: 'image' | 'video'
  filename: string
  /** 목록용 축소 이미지. media/ 밖이면 null */
  thumbUrl: string | null
  /** 크게 보기용. 원본을 그대로 보내면 수 MB 라 폭을 제한한다 */
  fullUrl: string | null
  /** 변형본과 비교할 참고용 원본. 변형 경로가 없으면 null */
  originalUrl: string | null
  altText: string | null
  /** 변형 경로가 있는지 나타내는 시각적 구분. 게시 가능 여부와는 별개다. */
  isVariation: boolean
  /** 등록된 변형과 첨부 ID·경로·해시가 일치한다. 파일 재검증이나 게시 승인은 아니다. */
  isVerifiedVariant?: boolean
  /** 사진 검사 판정. 자산 기록을 못 찾으면 null (변형본만 남은 경우 등) */
  screen: ScreenState | null
  /** 격리 사유 — 승인 화면에서 사람이 읽는다 */
  screenReason: string | null
  screenFlags: string[]
}

const THUMB_WIDTH = 320
const FULL_WIDTH = 1400

type PreviewMetadata = {
  id: number
  screen_state: ScreenState | null
  screen_reason: string | null
  screen_flags: string | null
  verified_variant: number
}

/**
 * 자산 ID로 검사 판정과 변형 등록 정보를 찾는다. ID가 없는 기존 첨부만 정확한 경로로 찾는다.
 * 게시 이력을 위해 보관된 자산·사용 완료 자산과 현재 선택되지 않은 과거 변형도 포함한다.
 */
function previewMetadata(postIds: number[]): Map<number, PreviewMetadata> {
  const out = new Map<number, PreviewMetadata>()
  if (postIds.length === 0) return out
  const marks = postIds.map(() => '?').join(',')
  const rows = getDb()
    .prepare(
      `SELECT m.id, a.screen_state, a.screen_reason, a.screen_flags,
         CASE WHEN m.kind='image' AND a.kind='image' AND a.id=m.asset_id
           AND a.path=m.local_path AND a.source_sha256=m.source_sha256
           AND v.asset_id=m.asset_id AND v.source_sha256=m.source_sha256
           AND v.sha256=m.media_sha256 AND v.path=m.generated_path
           THEN 1 ELSE 0 END AS verified_variant
       FROM post_media m
       LEFT JOIN media_assets a ON a.id=m.asset_id OR (m.asset_id IS NULL AND a.path=m.local_path)
       LEFT JOIN media_variants v ON v.id=m.variant_id
       WHERE m.post_id IN (${marks})`,
    )
    .all(...postIds) as PreviewMetadata[]
  for (const r of rows) out.set(r.id, r)
  return out
}

function toView(row: PostMediaRow, metadata?: PreviewMetadata): PostMediaView {
  const isVideo = row.kind === 'video'
  const source = isVideo ? row.local_path : row.generated_path || row.local_path
  const hash = (isVideo || row.generated_path ? row.media_sha256 : row.source_sha256) ?? undefined
  return {
    id: row.id,
    kind: row.kind,
    filename: path.basename(source),
    // 비디오는 sharp 로 줄일 수 없으므로 폭을 주지 않는다 (라우트가 Range 로 스트리밍한다)
    thumbUrl: mediaPreviewUrl(source, isVideo ? undefined : THUMB_WIDTH, hash),
    fullUrl: mediaPreviewUrl(source, isVideo ? undefined : FULL_WIDTH, hash),
    originalUrl: !isVideo && row.generated_path
      ? mediaPreviewUrl(row.local_path, FULL_WIDTH, row.source_sha256 ?? undefined) : null,
    altText: row.alt_text,
    isVariation: Boolean(row.generated_path),
    isVerifiedVariant: metadata?.verified_variant === 1,
    screen: metadata?.screen_state ?? null,
    screenReason: metadata?.screen_reason ?? null,
    screenFlags: screenFlagLabels(metadata?.screen_flags ?? null),
  }
}

/** 여러 게시물의 미디어를 한 번에 — 목록 화면에서 행마다 쿼리가 나가지 않게 한다. */
export function postMediaViews(postIds: number[]): Map<number, PostMediaView[]> {
  const rows = getPostMediaMany(postIds)
  const metadata = previewMetadata(postIds)
  const out = new Map<number, PostMediaView[]>()
  for (const row of rows) {
    const view = toView(row, metadata.get(row.id))
    const list = out.get(row.post_id)
    if (list) list.push(view)
    else out.set(row.post_id, [view])
  }
  return out
}
