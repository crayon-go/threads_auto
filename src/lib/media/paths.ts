/**
 * media/ 디렉토리 경로와 파일명 규칙.
 *
 * 사용자는 Finder 로 media/inbox(인물 없음) 또는 media/inbox_person(인물 있음)에
 * 파일을 넣는다. 브라우저 업로드는 스캐너와 분리된 uploads 에 저장한다.
 * 등록된 원본과 변형 파일은 이동하지 않으며 검사·게시·보관 상태는 DB에서 관리한다.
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
 * 기억하며 파일 경로를 바꾸지 않는다.
 */
export const INBOX_PERSON_DIR = path.join(ROOT, 'media', 'inbox_person')
/** Browser copies stay outside the inbox scanner, including while validation is in flight. */
export const UPLOAD_DIR = path.join(ROOT, 'media', 'uploads')
/** 예전 삭제 흐름의 보존 경로. 현재 미디어 보관은 DB 상태만 변경한다. */
export const TRASH_DIR = path.join(ROOT, 'media', 'trash')
/** 예전 검사 통과 파일이 남을 수 있는 경로. 현재 검사는 파일을 옮기지 않는다. */
export const READY_DIR = path.join(ROOT, 'media', 'ready')
/** 예전 격리 파일 보존 경로. 현재 차단 여부는 DB에 기록한다. */
export const BLOCKED_DIR = path.join(ROOT, 'media', 'blocked')
/** 예전 사용 완료 파일 보존 경로. 현재 사용 완료 처리도 경로를 유지한다. */
export const USED_DIR = path.join(ROOT, 'media', 'used')
export const GENERATED_DIR = path.join(ROOT, 'media', 'generated')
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
      TRASH_DIR,
      READY_DIR,
      BLOCKED_DIR,
      USED_DIR,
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
