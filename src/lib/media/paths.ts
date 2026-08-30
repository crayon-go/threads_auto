/**
 * media/ 디렉토리 경로와 파일명 규칙.
 *
 * 사용자는 Finder 로 media/inbox(인물 없음) 또는 media/inbox_person(인물 있음)에
 * 파일을 넣는다. 검사(media-screener)를 통과하면 ready 로, 걸리면 blocked 로 옮겨진다.
 * 게시가 끝나면 used 로 옮겨 "1회 사용 후 아카이브" 정책을 지킨다.
 *
 *   inbox / inbox_person → (검사 통과) ready → (게시) used
 *                        → (검사 탈락) blocked
 *   화면에서 삭제하면 → trash (앱은 파일을 영구 삭제하지 않는다)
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
 * AI 판정보다 "어느 폴더에 넣었나" 가 정확하다. 넣은 뒤에는 DB(subject)가 기억하므로
 * ready/used 로 옮겨져도 분류가 유지된다.
 */
export const INBOX_PERSON_DIR = path.join(ROOT, 'media', 'inbox_person')
/**
 * 화면의 '삭제' 버튼이 원본을 옮겨 두는 곳. 대장(DB)에서는 지워지지만 파일은 남는다 —
 * 앱이 사용자의 원본을 영구 삭제하지 않기 위한 완충 지대다. 비우는 것은 사람이 한다.
 */
export const TRASH_DIR = path.join(ROOT, 'media', 'trash')
/**
 * 검사를 통과한 사진만 모이는 게시 풀.
 *
 * inbox 와 나누는 이유: 사람이 방금 넣은 파일과 "쓸 수 있다고 확인된" 파일이 같은
 * 폴더에 있으면 Finder 에서 구분이 안 되고, 검사 전 파일이 게시에 섞여 들어간다.
 */
export const READY_DIR = path.join(ROOT, 'media', 'ready')
/** 검사에 걸린 사진 격리소. 지우지 않는다 — 사람이 보고 되돌릴 수 있어야 한다. */
export const BLOCKED_DIR = path.join(ROOT, 'media', 'blocked')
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
    [
      INBOX_DIR,
      INBOX_PERSON_DIR,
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
