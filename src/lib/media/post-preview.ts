/**
 * 게시물에 붙은 미디어를 화면에서 볼 수 있는 서명 URL 로 바꾼다.
 *
 * 미리보기는 **게시에 실제로 쓰이는 파일**을 보여 준다 (publisher 와 같은 규칙:
 * 변형본이 있으면 변형본, 없으면 원본). 승인 화면에서 원본을 보고 승인했는데
 * 다른 그림이 올라가면 확인의 의미가 없다.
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
  /** 변형본이 올라갈 때의 **수정 전** 원본. 변형이 없으면 null */
  originalUrl: string | null
  altText: string | null
  /** 원본 대신 gpt-image-2 변형본이 올라가는 경우 */
  isVariation: boolean
  /** 사진 검사 판정. 자산 기록을 못 찾으면 null (변형본만 남은 경우 등) */
  screen: ScreenState | null
  /** 격리 사유 — 승인 화면에서 사람이 읽는다 */
  screenReason: string | null
  screenFlags: string[]
}

const THUMB_WIDTH = 320
const FULL_WIDTH = 1400

type ScreenRow = { screen_state: ScreenState; screen_reason: string | null; screen_flags: string | null }

/**
 * 붙은 파일의 검사 판정을 원본 경로로 찾아온다.
 *
 * 승인 큐가 이걸 보여 주지 않으면 검사의 의미가 절반이다 — 사람이 "승인" 을 누르는 순간이
 * 마지막 관문이고, 격리된 사진이 붙어 있다는 사실을 그 화면에서 알아야 한다.
 */
function screenByPath(paths: string[]): Map<string, ScreenRow> {
  const out = new Map<string, ScreenRow>()
  if (paths.length === 0) return out
  const marks = paths.map(() => '?').join(',')
  const rows = getDb()
    .prepare(
      `SELECT path, screen_state, screen_reason, screen_flags FROM media_assets WHERE path IN (${marks})`,
    )
    .all(...paths) as (ScreenRow & { path: string })[]
  for (const r of rows) out.set(r.path, r)
  return out
}

function toView(row: PostMediaRow, screen?: ScreenRow): PostMediaView {
  const source = row.generated_path || row.local_path
  const isVideo = row.kind === 'video'
  return {
    id: row.id,
    kind: row.kind,
    filename: path.basename(source),
    // 비디오는 sharp 로 줄일 수 없으므로 폭을 주지 않는다 (라우트가 Range 로 스트리밍한다)
    thumbUrl: mediaPreviewUrl(source, isVideo ? undefined : THUMB_WIDTH),
    fullUrl: mediaPreviewUrl(source, isVideo ? undefined : FULL_WIDTH),
    // 변형본이 올라갈 때만 원본을 같이 넘긴다 — 얼굴·옷차림이 바뀌었는지는 나란히 봐야 판단된다
    originalUrl: row.generated_path ? mediaPreviewUrl(row.local_path, FULL_WIDTH) : null,
    altText: row.alt_text,
    isVariation: Boolean(row.generated_path),
    screen: screen?.screen_state ?? null,
    screenReason: screen?.screen_reason ?? null,
    screenFlags: screenFlagLabels(screen?.screen_flags ?? null),
  }
}

/** 여러 게시물의 미디어를 한 번에 — 목록 화면에서 행마다 쿼리가 나가지 않게 한다. */
export function postMediaViews(postIds: number[]): Map<number, PostMediaView[]> {
  const rows = getPostMediaMany(postIds)
  const screens = screenByPath(rows.map((r) => r.local_path))
  const out = new Map<number, PostMediaView[]>()
  for (const row of rows) {
    const view = toView(row, screens.get(row.local_path))
    const list = out.get(row.post_id)
    if (list) list.push(view)
    else out.set(row.post_id, [view])
  }
  return out
}
