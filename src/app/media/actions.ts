'use server'

import { revalidatePath } from 'next/cache'
import { logInfo, logWarn } from '@/lib/activity-log'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { formatBytes } from '@/lib/media/spec'
import {
  listAssets,
  saveUpload,
  scanInbox,
  type MediaAssetRow,
} from '@/lib/services/media-manager'
import { getSettings } from '@/lib/settings'
import type { VariationProgress } from '@/lib/services/variation-queue'

export type ActionResult = { ok: boolean; message: string }

/** '지금 스캔' 버튼 — 잡을 기다리지 않고 inbox 를 즉시 반영한다. */
export async function scanNow(): Promise<ActionResult> {
  const r = await scanInbox()
  revalidatePath('/media')

  const rejected = r.rejected.length ? ` 게시 불가 ${r.rejected.length}개 — ${r.rejected[0].reason}` : ''
  if (r.added === 0 && r.missing === 0) {
    const skipped = r.skipped.length ? ` (지원하지 않는 파일 ${r.skipped.length}개는 건너뜀)` : ''
    return { ok: true, message: `새로 추가된 파일이 없습니다.${skipped}` }
  }
  const parts = [r.added ? `신규 ${r.added}개` : '', r.missing ? `사라짐 ${r.missing}개` : '']
  return {
    ok: r.rejected.length === 0,
    message: `스캔 완료 — ${parts.filter(Boolean).join(', ')}.${rejected}`,
  }
}

/** 파일을 고친 뒤 다시 검사한다. 통과하면 게시 대상으로 되돌린다. */
export async function recheckAsset(assetId: number): Promise<ActionResult> {
  const { recheck } = await import('@/lib/services/media-manager')
  const r = await recheck(assetId)
  revalidatePath('/media')
  return r
}

/* ── 게시 전 사진 검사 ────────────────────────────────────── */

/**
 * 이 사진만 지금 검사한다. 비전 호출 1회라 몇 초 안에 끝나므로 액션 안에서 기다린다.
 */
export async function screenNow(assetId: number): Promise<ActionResult> {
  const { rescreenAsset } = await import('@/lib/services/media-screener')
  const r = await rescreenAsset(assetId)
  revalidatePath('/media')
  if ('error' in r) return { ok: false, message: `검사 실패: ${r.error}` }
  if (r.state === 'blocked') return { ok: false, message: `격리했습니다 — ${r.reason ?? '사유 없음'}` }
  if (r.state === 'skipped') return { ok: true, message: r.reason ?? '검사를 건너뛰었습니다.' }
  return { ok: true, message: '통과했습니다. 게시에 쓸 수 있습니다.' }
}

/** AI 가 잘못 막은 사진을 사람이 되살린다. */
export async function passAsset(assetId: number): Promise<ActionResult> {
  const { approveBlocked } = await import('@/lib/services/media-screener')
  const r = await approveBlocked(assetId)
  revalidatePath('/media')
  return r
}

/** 통과한 사진을 사람이 직접 격리한다. */
export async function quarantineAsset(assetId: number): Promise<ActionResult> {
  const { blockAsset } = await import('@/lib/services/media-screener')
  const r = await blockAsset(assetId, '사람이 직접 격리했습니다.')
  revalidatePath('/media')
  return r
}

/**
 * 미검사 사진을 전부 검사한다.
 *
 * 응답을 기다리지 않는다 — 수백 장이면 수십 분이라 Server Action 안에서 끝낼 수 없다.
 * 화면을 새로고침하면 진행된 개수가 보인다.
 */
export async function screenAll(): Promise<ActionResult> {
  const { startBulkScreen } = await import('@/lib/services/media-screener')
  if (!isClaudeConfigured()) {
    return { ok: false, message: 'Claude 키가 없어 검사할 수 없습니다. .env.local 을 확인하세요.' }
  }
  const r = startBulkScreen()
  revalidatePath('/media')
  if (!r.started) {
    return r.pending === 0
      ? { ok: true, message: '검사할 사진이 없습니다.' }
      : { ok: true, message: `이미 검사가 돌고 있습니다 (남은 ${r.pending}장).` }
  }
  return {
    ok: true,
    message: `${r.pending}장 검사를 시작했습니다. 백그라운드로 진행되니 잠시 뒤 새로고침하세요.`,
  }
}

/** 브라우저 업로드. 여러 파일을 한 번에 받는다. 인물 유무는 폼의 라디오가 정한다. */
export async function uploadMedia(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const files = formData.getAll('files').filter((f): f is File => f instanceof File && f.size > 0)
  if (files.length === 0) return { ok: false, message: '파일을 선택하세요.' }
  const subject = formData.get('subject') === 'person' ? 'person' : 'scene'

  const errors: string[] = []
  let saved = 0
  for (const file of files) {
    const bytes = Buffer.from(await file.arrayBuffer())
    const r = await saveUpload(file.name, bytes, subject)
    if (r.ok) saved++
    else errors.push(r.error)
  }

  revalidatePath('/media')
  if (saved === 0) return { ok: false, message: errors.join(' / ') }
  const suffix = errors.length ? ` (${errors.length}개 실패: ${errors[0]})` : ''
  return { ok: true, message: `${saved}개를 업로드했습니다.${suffix}` }
}

/**
 * 변형을 대기열에 넣는다. **즉시 돌아온다.**
 *
 * 예전에는 이 액션 안에서 2분을 기다렸다. 브라우저는 Server Action 을 한 번에 하나씩
 * 보내므로 그 2분 동안 같은 화면의 삭제·분류가 전부 뒤에 줄을 섰다 — "삭제 버튼이 안
 * 된다" 는 제보의 원인이다. 지금은 넣기만 하고, 실행은 variation-queue 가 동시 5장까지
 * 돌린다. 카드는 진행 상황을 폴링해 그린다.
 */
export async function queueVariation(assetId: number): Promise<ActionResult> {
  if (!isAzureImageConfigured()) {
    return { ok: false, message: 'Azure OpenAI 설정이 비어 있습니다. .env.local 을 확인하세요.' }
  }
  if (!getSettings().image_variation_prompt.trim()) {
    return { ok: false, message: '설정에서 이미지 변형 프롬프트를 먼저 입력하세요.' }
  }
  const { enqueueVariation } = await import('@/lib/services/variation-queue')
  // 사람이 직접 눌렀으면 실패 한도를 무시한다 — 프롬프트를 고친 뒤 다시 시도하는 경로다
  const r = enqueueVariation(assetId, { force: true })
  if (!r.ok) return r
  return {
    ok: true,
    message: r.started
      ? `변형을 시작했습니다 (약 2분). 진행 중 ${r.running}장.`
      : `대기열에 넣었습니다. 진행 중 ${r.running}장이 끝나면 차례대로 시작합니다 (대기 ${r.queued}장).`,
  }
}

/** 한 장의 변형을 취소한다. 대기 중이면 빼고, 실행 중이면 요청을 끊는다. */
export async function cancelVariationAction(assetId: number): Promise<ActionResult> {
  const { cancelVariation } = await import('@/lib/services/variation-queue')
  return cancelVariation(assetId)
}

/** 진행 중·대기 중인 변형을 전부 취소한다. */
export async function cancelAllVariationsAction(): Promise<ActionResult> {
  const { cancelAllVariations } = await import('@/lib/services/variation-queue')
  const r = cancelAllVariations()
  return { ok: r.ok, message: r.message }
}

/** 변형 대기열 진행 상황. 화면이 돌고 있는 동안 1.5초마다 부른다. */
export async function variationQueueProgress(): Promise<VariationProgress> {
  const { variationProgress } = await import('@/lib/services/variation-queue')
  return variationProgress()
}

/** 변형본을 지우고 원본으로 게시하게 만든다 (결과가 마음에 안 들 때). */
export async function discardVariation(assetId: number): Promise<ActionResult> {
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id = ?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }

  const { variationPath } = await import('@/lib/services/media-manager')
  const p = await variationPath(asset.path)
  if (!p) return { ok: false, message: '변형본이 없습니다.' }

  const fs = await import('node:fs/promises')
  await fs.unlink(p).catch((e) => logWarn('media', '변형본 삭제 실패', { error: e }))
  // 이미 게시물에 붙어 있으면 그 참조도 끊어 원본으로 게시되게 한다
  getDb()
    .prepare('UPDATE post_media SET generated_path = NULL WHERE generated_path = ?')
    .run(p)
  logInfo('media', `변형본 삭제: ${asset.filename}`)
  revalidatePath('/media')
  return { ok: true, message: '변형본을 삭제했습니다. 이 사진은 원본으로 게시됩니다.' }
}

/**
 * 자산을 삭제한다 — 대장에서 지우고 원본(변형본 포함)은 media/trash 로 옮긴다.
 * 변형이 돌고 있으면 먼저 끊는다. 삭제는 변형을 기다리지 않는다.
 */
export async function deleteAsset(assetId: number): Promise<ActionResult> {
  const { cancelVariation } = await import('@/lib/services/variation-queue')
  cancelVariation(assetId)
  const { trashAsset } = await import('@/lib/services/media-manager')
  const r = await trashAsset(assetId)
  revalidatePath('/media')
  return r
}

/** 인물 유무를 사람이 직접 지정한다 (미분류 자산 정리, 잘못 넣은 폴더 교정). */
export async function classifySubject(
  assetId: number,
  subject: 'person' | 'scene',
): Promise<ActionResult> {
  const { setSubject } = await import('@/lib/services/media-manager')
  const r = setSubject(assetId, subject)
  revalidatePath('/media')
  return r
}

/**
 * 카테고리가 비어 있는 사진을 전부 분류한다 (백그라운드).
 * 카테고리 기능 전에 검사를 마친 사진들을 채우는 백필 경로다.
 */
export async function categorizeAll(): Promise<ActionResult> {
  const { startBulkCategorize } = await import('@/lib/services/media-screener')
  if (!isClaudeConfigured()) {
    return { ok: false, message: 'Claude 키가 없어 분류할 수 없습니다. .env.local 을 확인하세요.' }
  }
  const r = startBulkCategorize()
  revalidatePath('/media')
  if (!r.started) {
    return r.pending === 0
      ? { ok: true, message: '분류할 사진이 없습니다.' }
      : { ok: true, message: `이미 분류가 돌고 있습니다 (남은 ${r.pending}장).` }
  }
  return { ok: true, message: `${r.pending}장 분류를 시작했습니다.` }
}

/** 진행 중인 카테고리 분류를 멈춘다. 이미 매겨진 분류는 남는다. */
export async function cancelCategorize(): Promise<ActionResult> {
  const { cancelBulkCategorize } = await import('@/lib/services/media-screener')
  const r = cancelBulkCategorize()
  revalidatePath('/media')
  return r
}

export type BulkProgress = {
  categorize: { running: boolean; total: number; done: number; failed: number }
  screen: { running: boolean; remaining: number }
}

/**
 * 백그라운드 작업(검사·분류) 진행 상황. 패널이 돌고 있는 동안 1.5초마다 불러
 * "12/255" 를 그리고, 끝난 것을 감지하면 화면을 새로고침한다 — 실행이 요청 밖에서
 * 돌기 때문에 서버가 화면을 밀어 줄 방법이 없어 폴링으로 당겨 온다.
 */
export async function bulkProgress(): Promise<BulkProgress> {
  const { categorizeProgress, countPendingScreen, isBulkScreenRunning } = await import(
    '@/lib/services/media-screener'
  )
  return {
    categorize: categorizeProgress(),
    screen: { running: isBulkScreenRunning(), remaining: countPendingScreen() },
  }
}

/** 화면용 요약 — 총 용량은 목록 쿼리로는 안 나오므로 여기서 계산한다. */
export async function assetSummary() {
  const assets = listAssets()
  const bytes = assets.reduce((sum, a) => sum + (a.bytes ?? 0), 0)
  return { count: assets.length, totalSize: formatBytes(bytes) }
}
