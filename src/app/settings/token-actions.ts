'use server'

import { revalidatePath } from 'next/cache'
import { isMockMode } from '@/lib/env'
import {
  clearToken,
  refreshProfileInfo,
  refreshTokenNow,
  saveToken,
} from '@/lib/services/token-manager'
import type { ActionResult } from './actions'

function revalidateAll() {
  revalidatePath('/settings')
  revalidatePath('/')
  revalidatePath('/queue')
  revalidatePath('/reply-queue')
  revalidatePath('/posts')
}

/** 붙여넣은 토큰을 검증하고 저장한다 (User Token Generator 경로). */
export async function saveTokenAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const raw = String(formData.get('token') ?? '')
  const result = await saveToken(raw)
  if (!result.ok) return { ok: false, message: result.error }

  revalidateAll()
  const who = result.username ? `@${result.username}` : result.userId
  return {
    ok: true,
    message: `${who} 계정으로 연결했습니다.${result.exchanged ? ' 60일 장기 토큰으로 교환했습니다.' : ''}`,
  }
}

export async function refreshTokenAction(): Promise<ActionResult> {
  const result = await refreshTokenNow(true)
  revalidateAll()
  return result.ok
    ? { ok: true, message: '토큰을 갱신했습니다. 만료일이 60일 뒤로 연장됐습니다.' }
    : { ok: false, message: result.error }
}

export async function refreshProfileAction(): Promise<ActionResult> {
  const result = await refreshProfileInfo()
  revalidateAll()
  return result.ok
    ? { ok: true, message: '계정 정보를 다시 읽었습니다.' }
    : { ok: false, message: result.error }
}

export async function clearTokenAction(): Promise<ActionResult> {
  if (isMockMode()) return { ok: false, message: '모의 모드에서는 실제 토큰 설정을 변경하지 않습니다. 토큰은 삭제되지 않았습니다.' }
  clearToken()
  revalidateAll()
  return { ok: true, message: '토큰을 삭제했습니다.' }
}
