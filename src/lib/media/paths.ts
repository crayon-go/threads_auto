/**
 * media/ 디렉토리 경로와 파일명 규칙.
 *
 * 사용자는 Finder 로 media/inbox(인물 없음) 또는 media/inbox_person(인물 있음)에
 * 파일을 넣는다. 브라우저 업로드는 스캐너와 분리된 uploads 에 저장한다.
 *
 * 변형본이 생긴 사진은 정리한다 (2026-11-13 사용자, media-folders.ts):
 *   원본   → media/origin/inbox, media/origin/inbox_person
 *   변형본 → media/generated/inbox, media/generated/inbox_person
 * 그래서 inbox 에는 아직 변형하지 않은 사진만 남는다. 옮길 때 DB 경로를 함께 바꾸고, 검사·게시·보관 상태는 DB가 관리한다.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

const ROOT = process.cwd()

/**
 * 사람이 파일을 넣는 곳. 여기 있는 파일은 아직 게시에 쓰이지 않는다 (검사 대기).
 * 여기 넣은 사진은 **인물 없음**(사물·풍경 등)으로 분류된다.
 */
export const INBOX_DIR = path.join(ROOT, 'media', 'inbox')
/**
 * 인물이 있는 사진(셀카, 얼굴 가린 사진 등)을 넣는 곳.
 *
 * 폴더로 나누는 이유: 인물 유무는 사용자가 사진을 넣는 순간 이미 알고 있는 사실이라,
 * AI 판정보다 "어느 폴더에 넣었나" 가 정확하다. 등록 후 분류와 사용 상태는 DB가
 * 기억한다. 변형본이 생기면 원본은 origin/inbox_person 으로 옮긴다 (mediaFolderOf 가 폴더를 기억한다).
 */
export const INBOX_PERSON_DIR = path.join(ROOT, 'media', 'inbox_person')
/** Browser copies stay outside the inbox scanner, including while validation is in flight. */
export const UPLOAD_DIR = path.join(ROOT, 'media', 'uploads')
/** 변형본 폴더. 바로 아래(예전 변형본·이미지 생성 결과)와 inbox·inbox_person 하위 폴더를 쓴다 */
export const GENERATED_DIR = path.join(ROOT, 'media', 'generated')
/** 변형본이 생긴 사진의 원본 보관소 */
export const ORIGIN_DIR = path.join(ROOT, 'media', 'origin')

/** 사진이 들어온 폴더 — 원본·변형본을 같은 이름의 하위 폴더에 둔다 */
export type MediaFolder = 'inbox' | 'inbox_person'
export const originDir = (folder: MediaFolder) => path.join(ORIGIN_DIR, folder)
/** 모자이크하기 전 원본 사본. 사진을 완전 삭제할 때 같이 지운다 (asset-<id>-… 로 찾는다) */
export const MOSAIC_BACKUP_DIR = path.join(ORIGIN_DIR, 'before-mosaic')
export const mosaicBackupPrefix = (assetId: number) => `asset-${assetId}-`
export const generatedDir = (folder: MediaFolder) => path.join(GENERATED_DIR, folder)
/** 변형본이 있어도 되는 폴더 (예전 변형본은 generated 바로 아래에 있다) */
export const GENERATED_DIRS: readonly string[] = [GENERATED_DIR, generatedDir('inbox'), generatedDir('inbox_person')]

/** 이 원본은 어느 폴더에서 왔나 — 넣은 폴더가 정답이고, 모르면 인물 분류로 정한다 */
export function mediaFolderOf(asset: { path: string; subject?: string | null }): MediaFolder {
  const dir = path.dirname(path.resolve(asset.path))
  if (dir === INBOX_PERSON_DIR || dir === originDir('inbox_person')) return 'inbox_person'
  if (dir === INBOX_DIR || dir === originDir('inbox')) return 'inbox'
  return asset.subject === 'person' ? 'inbox_person' : 'inbox'
}
/**
 * 이미지 생성 화면(/studio)의 결과 보관소.
 *
 * 생성 결과는 사람이 고르는 후보라 inbox 스캐너와 분리한다. 완료 결과를 보내면
 * 원본 사본은 uploads, 최종 변형 사본은 generated에 저장하고 DB로 연결한다.
 */
export const STUDIO_DIR = path.join(ROOT, 'media', 'studio')
/** studio 업로드 원본. 결과 폴더와 섞이면 갤러리에 원본이 같이 뜬다. */
export const STUDIO_SRC_DIR = path.join(STUDIO_DIR, '_source')

export async function ensureMediaDirs(): Promise<void> {
  await Promise.all(
    [
      INBOX_DIR,
      INBOX_PERSON_DIR,
      UPLOAD_DIR,
      GENERATED_DIR,
      generatedDir('inbox'),
      generatedDir('inbox_person'),
      originDir('inbox'),
      originDir('inbox_person'),
      STUDIO_DIR,
      STUDIO_SRC_DIR,
    ].map((d) => fs.mkdir(d, { recursive: true })),
  )
}

/**
 * 사용자가 입력한 저장 폴더 이름을 studio 안의 실제 경로로 바꾼다.
 *
 * 브라우저는 임의의 OS 경로에 파일을 쓸 수 없으므로, "다운로드 경로" 는 두 단계로 나뉜다:
 * 여기(프로젝트 안 폴더)에 항상 저장하고, 고른 것만 브라우저로 내려받는다.
 * `..` 이나 절대경로가 들어와도 studio 밖으로 나가지 못하게 한 칸으로 눌러 준다.
 */
export function studioFolderPath(folder: string | null | undefined): string {
  const name = (folder ?? '')
    .replace(/[\\/]+/g, '_')
    .replace(/[^\w가-힣.-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 60)
  return name ? path.join(STUDIO_DIR, name) : STUDIO_DIR
}

/**
 * 사용자가 넣은 파일명을 그대로 쓰면 경로 탈출(../)이나 충돌 위험이 있다.
 * 확장자만 살리고 나머지는 안전한 문자로 정리한다.
 */
export function safeFilename(original: string): string {
  const ext = path.extname(original).toLowerCase()
  const base = path
    .basename(original, path.extname(original))
    .replace(/[^\w가-힣.-]+/g, '_')
    .slice(0, 60)
  return `${base || 'media'}${ext}`
}

/** 같은 이름이 이미 있으면 -2, -3 을 붙인다. 덮어쓰지 않는다. */
export async function uniquePath(dir: string, filename: string): Promise<string> {
  const ext = path.extname(filename)
  const base = path.basename(filename, ext)
  for (let i = 1; i < 500; i++) {
    const candidate = path.join(dir, i === 1 ? filename : `${base}-${i}${ext}`)
    try {
      await fs.access(candidate)
    } catch {
      return candidate // 없으면 이 이름을 쓴다
    }
  }
  throw new Error('같은 이름의 파일이 너무 많습니다. media/inbox 를 정리하세요.')
}

/** 경로가 media/ 밖을 가리키지 않는지 확인한다 (경로 탈출 방어). */
export function isInsideMedia(p: string): boolean {
  const resolved = path.resolve(p)
  const mediaRoot = path.join(ROOT, 'media')
  return resolved === mediaRoot || resolved.startsWith(mediaRoot + path.sep)
}

/** 화면 표시용 상대 경로 (media/inbox/foo.jpg) */
export function relativeToProject(p: string): string {
  return path.relative(ROOT, p)
}
