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

export async function ensureMediaDirs(): Promise<void> {
  await Promise.all(
    [INBOX_DIR, USED_DIR, GENERATED_DIR].map((d) => fs.mkdir(d, { recursive: true })),
  )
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
