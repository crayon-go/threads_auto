'use server'

import { revalidatePath } from 'next/cache'
import { logInfo, logWarn } from '@/lib/activity-log'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { getDb } from '@/lib/db'
import { formatBytes } from '@/lib/media/spec'
import {
  listAssets,
  saveUpload,
  scanInbox,
  type MediaAssetRow,
} from '@/lib/services/media-manager'
import { getSettings } from '@/lib/settings'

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

/** 브라우저 업로드. 여러 파일을 한 번에 받는다. */
export async function uploadMedia(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const files = formData.getAll('files').filter((f): f is File => f instanceof File && f.size > 0)
  if (files.length === 0) return { ok: false, message: '파일을 선택하세요.' }

  const errors: string[] = []
  let saved = 0
  for (const file of files) {
    const bytes = Buffer.from(await file.arrayBuffer())
    const r = await saveUpload(file.name, bytes)
    if (r.ok) saved++
    else errors.push(r.error)
  }

  revalidatePath('/media')
  if (saved === 0) return { ok: false, message: errors.join(' / ') }
  const suffix = errors.length ? ` (${errors.length}개 실패: ${errors[0]})` : ''
  return { ok: true, message: `${saved}개를 업로드했습니다.${suffix}` }
}

/**
 * 변형본을 지금 만든다.
 *
 * **약 2분이 걸린다.** Server Action 은 응답이 올 때까지 열려 있으므로 사용자가 기다리게
 * 되지만, "지금 이 사진의 결과를 보고 프롬프트를 고치고 싶다" 는 요구에는 이 경로가 맞다.
 * 자동 게시 흐름에서는 절대 이 함수를 쓰지 않고 잡이 미리 만들어 둔 것을 쓴다.
 */
export async function generateVariation(assetId: number): Promise<ActionResult> {
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id = ?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }
  if (asset.kind !== 'image') return { ok: false, message: '비디오는 변형하지 않습니다.' }
  if (!isAzureImageConfigured()) {
    return { ok: false, message: 'Azure OpenAI 설정이 비어 있습니다. .env.local 을 확인하세요.' }
  }
  if (!getSettings().image_variation_prompt.trim()) {
    return { ok: false, message: '설정에서 이미지 변형 프롬프트를 먼저 입력하세요.' }
  }

  // 여기서 import 하는 이유: 모듈 최상단에서 끌어오면 이 액션을 쓰지 않는 요청도
  // sharp/Azure 클라이언트를 로드한다.
  const { ensureVariation } = await import('@/lib/services/media-manager')
  // 사람이 직접 눌렀으면 실패 한도를 무시한다 — 프롬프트를 고친 뒤 다시 시도하는 경로다
  const r = await ensureVariation(asset, { force: true })
  revalidatePath('/media')

  if (r.status === 'created') {
    logInfo('media', `수동 변형 완료: ${asset.filename}`)
    return { ok: true, message: `${asset.filename} 변형을 만들었습니다.` }
  }
  if (r.status === 'cached') return { ok: true, message: '이미 변형본이 있습니다.' }
  if (r.status === 'filtered') {
    return {
      ok: false,
      message: `안전 필터에 막혔습니다. 이 사진은 원본으로 게시됩니다. (${r.reason})`,
    }
  }
  if (r.status === 'skipped') return { ok: false, message: r.reason }
  return { ok: false, message: `변형 실패: ${r.reason}` }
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

/** 대장에서 자산을 지운다. 파일은 남긴다 — 사용자의 원본을 앱이 지우지 않는다. */
export async function forgetAsset(assetId: number): Promise<ActionResult> {
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id = ?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }
  if (asset.status === 'reserved') {
    return { ok: false, message: '게시 예정인 자산입니다. 해당 게시물을 먼저 정리하세요.' }
  }
  getDb().prepare('DELETE FROM media_assets WHERE id = ?').run(assetId)
  revalidatePath('/media')
  return {
    ok: true,
    message:
      asset.status === 'missing'
        ? '목록에서 제거했습니다.'
        : '목록에서 제거했습니다. 파일은 그대로 남아 있어 다음 스캔에서 다시 등록됩니다.',
  }
}

/** 화면용 요약 — 총 용량은 목록 쿼리로는 안 나오므로 여기서 계산한다. */
export async function assetSummary() {
  const assets = listAssets()
  const bytes = assets.reduce((sum, a) => sum + (a.bytes ?? 0), 0)
  return { count: assets.length, totalSize: formatBytes(bytes) }
}
