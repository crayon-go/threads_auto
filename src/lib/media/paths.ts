/**
 * media/ 디렉토리 경로와 파일명 규칙 (2026-12-14 사용자).
 *
 *   media/inbox     사용자가 Finder 로 사진을 넣는 곳. 스캔하면 대시보드 '사진' 에 보인다. 파일은 그대로 둔다.
 *                   브라우저로 올린 사진도 여기에 원래 이름으로 저장한다.
 *   media/uploaded  Threads 에 올라간 사진. 게시가 끝나면 inbox 에서 옮긴다 (대시보드 '업로드 완료').
 *   media/.posting  게시용 사본 — 위치·기기 메타데이터만 지운 것. Finder 에 안 보이게 점으로 시작한다.
 *   media/coupang   쿠팡글 상품 사진·후킹 이미지 (앱이 관리)
 *   media/studio    이미지 생성 결과
 */
import fs from 'node:fs/promises'
import path from 'node:path'

const ROOT = process.cwd()

/** 사람이 파일을 넣는 곳. 여기 넣은 사진은 인물 없는 사진으로 받는다 */
export const INBOX_DIR = path.join(ROOT, 'media', 'inbox')
/** 브라우저 업로드를 검증하는 동안 두는 곳 — 점으로 시작해 스캐너가 보지 않는다. 등록할 때 inbox 로 옮긴다 */
export const UPLOAD_DIR = path.join(INBOX_DIR, '.uploading')
/** Threads 에 올라간 사진 (media-folders.ts 가 게시 뒤 옮긴다) */
export const UPLOADED_DIR = path.join(ROOT, 'media', 'uploaded')
/** 게시용 사본 (메타데이터만 지운 사본·이미지 생성 결과) */
export const GENERATED_DIR = path.join(ROOT, 'media', '.posting')
/** 게시용 사본이 있어도 되는 폴더 */
export const GENERATED_DIRS: readonly string[] = [GENERATED_DIR]

/**
 * 이미지 생성 화면(/studio)의 결과 보관소.
 *
 * 생성 결과는 사람이 고르는 후보라 inbox 스캐너와 분리한다. 완료 결과를 보내면
 * 원본 사본은 inbox/.uploading, 최종 사본은 .posting 에 저장하고 DB로 연결한다.
 */
export const STUDIO_DIR = path.join(ROOT, 'media', 'studio')
/** studio 업로드 원본. 결과 폴더와 섞이면 갤러리에 원본이 같이 뜬다. */
export const STUDIO_SRC_DIR = path.join(STUDIO_DIR, '_source')

export async function ensureMediaDirs(): Promise<void> {
  await Promise.all(
    [
      INBOX_DIR,
      UPLOAD_DIR,
      UPLOADED_DIR,
      GENERATED_DIR,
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
  throw new Error(`같은 이름의 파일이 너무 많습니다. ${path.relative(ROOT, dir)} 를 정리하세요.`)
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
