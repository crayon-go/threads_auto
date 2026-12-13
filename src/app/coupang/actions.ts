'use server'

import { revalidatePath } from 'next/cache'
import { COUPANG_ANGLES } from '@/lib/coupang/angles'
import { z } from 'zod'
import { coupangWork, runCoupangTask } from '@/lib/coupang/posts'

/** 뒤에서 도는 쿠팡 작업이 있는지 — 한 번에 하나씩 한다 */
const coupangBusy = () => Boolean(coupangWork().running)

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

const createSchema = z.object({
  keyword: z.string().trim().max(30).optional(),
  angle: z.enum(['auto', ...COUPANG_ANGLES]).default('auto'),
})

/** 쿠팡글 하나를 지금 만든다 (예약 없이 승인 큐로). 상품을 고르고 글을 쓰느라 1분 안팎 걸려서 뒤에서 돈다. */
export async function createCoupangPostAction(_prev: CoupangActionResult | null, formData: FormData): Promise<CoupangActionResult> {
  const parsed = createSchema.safeParse({ keyword: formData.get('keyword') || undefined, angle: formData.get('angle') || 'auto' })
  if (!parsed.success) return { ok: false, message: '검색어는 30자까지 입력할 수 있습니다.' }
  const { keyword, angle } = parsed.data
  if (coupangBusy()) return BUSY
  const started = runCoupangTask({ type: 'create', keyword: keyword || undefined, angle: angle === 'auto' ? undefined : angle })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: '상품을 고르고 후킹 이미지를 만들고 있습니다. 2~3분 걸립니다.' }
}

/** 쿠팡 실적(최근 30일)을 지금 받아 온다 */
export async function refreshCoupangReportAction(): Promise<CoupangActionResult> {
  if (coupangBusy()) return BUSY
  const started = runCoupangTask({ type: 'report' })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: '쿠팡 실적을 받아 오는 중입니다.' }
}

/** 올리기 전의 쿠팡글을 다른 상품으로 다시 고른다. */
export async function repickCoupangPostAction(postId: number, keyword: string): Promise<CoupangActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  if (keyword.length > 30) return { ok: false, message: '검색어는 30자까지 입력할 수 있습니다.' }
  if (coupangBusy()) return BUSY
  const started = runCoupangTask({ type: 'repick', postId, keyword: keyword.trim() || undefined })
  if (!started) return BUSY
  refresh()
  return { ok: true, message: '다른 상품을 고르고 후킹 이미지를 만들고 있습니다. 2~3분 걸립니다.' }
}
