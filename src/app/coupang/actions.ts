'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logInfo } from '@/lib/activity-log'
import { clearCoupangCredentials, setCoupangCredentials } from '@/lib/coupang/credentials'
import { createCoupangPost, repickCoupangPost, runCoupangWork } from '@/lib/coupang/posts'
import { checkCoupangLogin, clearCoupangLoginBackoff, coupangBusy } from '@/lib/coupang/session'

export type CoupangActionResult = { ok: boolean; message: string }

const BUSY: CoupangActionResult = { ok: false, message: '쿠팡 작업이 진행 중입니다. 끝난 뒤 다시 누르세요.' }

/**
 * 버튼을 누른 요청 안에서만 부른다. 뒤에서 도는 작업이 끝날 때 부르면 Next 가 '렌더 중 revalidatePath' 로 막는다
 * (2026-11-08 — 쿠팡글은 잘 만들어졌는데 이 오류가 '실패' 로 보였다). 작업 중에는 화면이 3초마다 스스로 새로 읽는다.
 */
function refresh() {
  revalidatePath('/coupang')
  revalidatePath('/queue')
}

const credentialsSchema = z.object({
  id: z.string().trim().min(1, '아이디를 입력하세요.').max(200),
  password: z.string().min(1, '비밀번호를 입력하세요.').max(200),
})

/** 비밀번호는 암호화해서 data/coupang 에만 둔다. 화면에는 저장 여부와 아이디만 돌려준다. */
export async function saveCoupangCredentialsAction(_prev: CoupangActionResult | null, formData: FormData): Promise<CoupangActionResult> {
  const parsed = credentialsSchema.safeParse({ id: formData.get('id'), password: formData.get('password') })
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? '입력을 확인하세요.' }
  setCoupangCredentials(parsed.data)
  clearCoupangLoginBackoff()
  logInfo('coupang', '쿠팡파트너스 로그인 정보를 저장했습니다', { id: parsed.data.id })
  refresh()
  return { ok: true, message: '저장했습니다. 로그인 확인을 눌러 보세요.' }
}

export async function clearCoupangCredentialsAction(): Promise<CoupangActionResult> {
  clearCoupangCredentials()
  refresh()
  return { ok: true, message: '로그인 정보를 지웠습니다.' }
}

/** 로그인 확인. headed 면 이 Mac 에 창을 띄워 캡차·추가 인증을 직접 마칠 수 있게 3분 기다린다. */
export async function checkCoupangLoginAction(headed: boolean): Promise<CoupangActionResult> {
  if (coupangBusy()) return BUSY
  const started = runCoupangWork(headed ? '직접 로그인' : '로그인 확인', async () => {
    const r = await checkCoupangLogin({ headed })
    return r.ok ? { ok: true, message: r.message } : { ok: false, error: r.message }
  })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: headed ? '이 Mac 에 쿠팡 창을 띄웠습니다. 로그인을 마치면 창이 닫힙니다 (최대 3분).' : '로그인을 확인하는 중입니다.' }
}

const createSchema = z.object({
  keyword: z.string().trim().max(30).optional(),
  angle: z.enum(['auto', 'crew', 'daily']).default('auto'),
})

/** 쿠팡글 하나를 지금 만든다 (예약 없이 승인 큐로). 쿠팡 창을 열어 1~3분 걸려서 뒤에서 돈다. */
export async function createCoupangPostAction(_prev: CoupangActionResult | null, formData: FormData): Promise<CoupangActionResult> {
  const parsed = createSchema.safeParse({ keyword: formData.get('keyword') || undefined, angle: formData.get('angle') || 'auto' })
  if (!parsed.success) return { ok: false, message: '검색어는 30자까지 입력할 수 있습니다.' }
  const { keyword, angle } = parsed.data
  if (coupangBusy()) return BUSY
  const started = runCoupangWork('쿠팡글 만들기', async () => {
    const r = await createCoupangPost({ keyword: keyword || undefined, angle: angle === 'auto' ? undefined : angle })
    return r.ok ? { ok: true, message: `쿠팡글 #${r.id} 을 승인 큐에 넣었습니다.` } : { ok: false, error: r.error }
  })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: '상품을 고르고 있습니다. 1~3분 걸립니다.' }
}

/** 쿠팡 실적(최근 30일)을 지금 받아 온다 */
export async function refreshCoupangReportAction(): Promise<CoupangActionResult> {
  if (coupangBusy()) return BUSY
  const started = runCoupangWork('쿠팡 실적 받기', async () => {
    const { fetchCoupangReport } = await import('@/lib/coupang/report')
    const r = await fetchCoupangReport()
    return r.ok ? { ok: true, message: `쿠팡 실적을 받았습니다 (${r.days}일).` } : { ok: false, error: r.error }
  })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: '쿠팡 실적을 받아 오는 중입니다. 1분 안팎 걸립니다.' }
}

/** 올리기 전의 쿠팡글을 다른 상품으로 다시 고른다. */
export async function repickCoupangPostAction(postId: number, keyword: string): Promise<CoupangActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  if (keyword.length > 30) return { ok: false, message: '검색어는 30자까지 입력할 수 있습니다.' }
  if (coupangBusy()) return BUSY
  const started = runCoupangWork(`쿠팡글 #${postId} 다른 상품으로`, async () => {
    const r = await repickCoupangPost(postId, { keyword: keyword.trim() || undefined })
    return r.ok ? { ok: true, message: `쿠팡글 #${postId} 의 상품을 바꿨습니다. 승인 큐에서 다시 확인하세요.` } : { ok: false, error: r.error }
  })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: '다른 상품을 고르고 있습니다. 1~3분 걸립니다.' }
}
