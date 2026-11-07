/**
 * 쿠팡파트너스 자동 로그인용 아이디·비밀번호 — naver_blog 의 coupang-credentials.ts 를 옮겨 왔다 (2026-11-07).
 *
 * - 비밀번호는 AES-256-GCM 암호문으로만 디스크에 둔다. DB·로그·화면 응답에 싣지 않는다.
 * - 저장 위치는 data/coupang/ (gitignore) — credential.enc + credential.key (0600).
 * - 키 파일과 암호문이 같은 폴더라 디스크에 접근할 수 있는 사람까지 막지는 못한다 (이 Mac 한 대에서만 돈다).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { coupangStatePath } from './paths'

const ALGO = 'aes-256-gcm'
const ENC_FILE = 'credential.enc'
const KEY_FILE = 'credential.key'

export type CoupangCredentials = { id: string; password: string }

type Stored = { id: string; iv: string; authTag: string; ciphertext: string }

function loadOrCreateKey(): Buffer {
  const file = coupangStatePath(KEY_FILE)
  if (fs.existsSync(file)) {
    const buf = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64')
    if (buf.length === 32) return buf
    throw new Error('쿠팡 키 파일이 손상됐습니다. 쿠팡 로그인 정보를 다시 저장하세요.')
  }
  const key = crypto.randomBytes(32)
  fs.writeFileSync(file, key.toString('base64'), { mode: 0o600 })
  return key
}

function readStored(): Stored | null {
  try {
    return JSON.parse(fs.readFileSync(coupangStatePath(ENC_FILE), 'utf8')) as Stored
  } catch {
    return null
  }
}

export function setCoupangCredentials(creds: CoupangCredentials): void {
  const id = creds.id.trim()
  if (!id || !creds.password) throw new Error('아이디와 비밀번호가 모두 필요합니다.')
  const key = loadOrCreateKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ALGO, key, iv)
  const ciphertext = Buffer.concat([cipher.update(creds.password, 'utf8'), cipher.final()])
  const stored: Stored = {
    id,
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
  fs.writeFileSync(coupangStatePath(ENC_FILE), JSON.stringify(stored), { mode: 0o600 })
}

/** 복호화한 자격증명. 자동 로그인만 부른다 — 화면 응답에 절대 싣지 않는다. */
export function getCoupangCredentials(): CoupangCredentials | null {
  const stored = readStored()
  if (!stored) return null
  try {
    const decipher = crypto.createDecipheriv(ALGO, loadOrCreateKey(), Buffer.from(stored.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(stored.authTag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(stored.ciphertext, 'base64')), decipher.final()])
    return { id: stored.id, password: plain.toString('utf8') }
  } catch {
    return null
  }
}

/** 저장 여부와 아이디만 (비밀번호는 내보내지 않는다). */
export function getCoupangCredentialStatus(): { saved: boolean; id: string | null } {
  const stored = readStored()
  return stored ? { saved: true, id: stored.id ?? null } : { saved: false, id: null }
}

export function clearCoupangCredentials(): void {
  fs.rmSync(coupangStatePath(ENC_FILE), { force: true })
}
