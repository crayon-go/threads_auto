/**
 * Threads 미디어 스펙과 파일 판별 규칙.
 *
 * 여기 값들은 공식 문서 기준이다. 업로드 시점에 미리 걸러내야
 * 컨테이너를 만들고 30초 기다린 뒤에야 INVALID_ASPEC_RATIO 를 받는 낭비를 피할 수 있다.
 */
import path from 'node:path'

/* ── 이미지 ────────────────────────────────────────────────── */

/** Threads 는 JPEG/PNG 만 받는다. gpt-image-2 도 WEBP 입력을 못 쓴다. */
export const IMAGE_EXTS = ['.jpg', '.jpeg', '.png'] as const
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024
/** 폭 320~1440px. 넘으면 sharp 로 줄인다. */
export const IMAGE_MIN_WIDTH = 320
export const IMAGE_MAX_WIDTH = 1440
/** 종횡비 10:1 이내 */
export const IMAGE_MAX_ASPECT = 10

/* ── 비디오 ────────────────────────────────────────────────── */

/** 사용자 결정: 비디오는 변형하지 않고 원본 그대로 올린다. */
export const VIDEO_EXTS = ['.mp4', '.mov'] as const
export const VIDEO_MAX_BYTES = 1024 * 1024 * 1024
export const VIDEO_MAX_SECONDS = 300

export type MediaKind = 'image' | 'video'

/** 확장자로 종류를 판별한다. 지원하지 않는 파일은 null (스캐너가 무시). */
export function detectKind(filename: string): MediaKind | null {
  const ext = path.extname(filename).toLowerCase()
  if ((IMAGE_EXTS as readonly string[]).includes(ext)) return 'image'
  if ((VIDEO_EXTS as readonly string[]).includes(ext)) return 'video'
  return null
}

/** 사람이 읽을 수 있는 크기 표기 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

/**
 * 업로드/게시 전 크기 검사. sharp 리사이즈로 고칠 수 있는 문제는
 * 여기서 막지 않고 (prepareImage 가 처리한다) 정말 못 쓰는 것만 거른다.
 */
export function validateSize(kind: MediaKind, bytes: number): string | null {
  if (kind === 'video' && bytes > VIDEO_MAX_BYTES) {
    return `비디오가 ${formatBytes(bytes)}로 1GB 제한을 넘습니다.`
  }
  // 이미지는 8MB 를 넘어도 리사이즈로 줄일 수 있으므로 통과시킨다
  return null
}
