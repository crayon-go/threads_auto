/**
 * media/ 디렉토리 경로와 파일명 규칙.
 *
 * 사용자는 Finder 로 media/inbox 에 파일을 넣는다. 게시가 끝나면 used 로 옮겨
 * "1회 사용 후 아카이브" 정책을 지킨다.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

const ROOT = process.cwd()

export const INBOX_DIR = path.join(ROOT, 'media', 'inbox')
export const USED_DIR = path.join(ROOT, 'media', 'used')
export const GENERATED_DIR = path.join(ROOT, 'media', 'generated')
/**
 * 이미지 생성 화면(/studio)의 결과 보관소.
 *
 * inbox 와 섞지 않는 이유: inbox 에 들어간 파일은 스캐너가 대장에 등록하고 게시 슬롯에
 * 배정한다. 생성 결과는 사람이 골라야 하는 후보라, 고른 것만 '보내기' 로 inbox 에 넣는다.
 */
export const STUDIO_DIR = path.join(ROOT, 'media', 'studio')
/** studio 업로드 원본. 결과 폴더와 섞이면 갤러리에 원본이 같이 뜬다. */
export const STUDIO_SRC_DIR = path.join(STUDIO_DIR, '_source')

export async function ensureMediaDirs(): Promise<void> {
  await Promise.all(
    [INBOX_DIR, USED_DIR, GENERATED_DIR, STUDIO_DIR, STUDIO_SRC_DIR].map((d) =>
      fs.mkdir(d, { recursive: true }),
    ),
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
