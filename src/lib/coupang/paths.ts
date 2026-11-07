import fs from 'node:fs'
import path from 'node:path'

/**
 * 쿠팡 로그인 상태를 두는 폴더 — 크롬 프로필, 암호화한 로그인 정보, 로그인 실패 기록.
 * naver_blog 와 프로필을 나눠 쓴다: 같은 프로필은 크롬 두 개가 동시에 열 수 없어 두 앱이 함께 돌면 서로 막는다.
 */
export function coupangStateDir(): string {
  const dir = process.env.COUPANG_STATE_DIR?.trim() || path.join(process.cwd(), 'data', 'coupang')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export function coupangStatePath(name: string): string {
  return path.join(coupangStateDir(), name)
}
