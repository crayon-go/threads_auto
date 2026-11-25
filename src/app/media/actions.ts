'use server'

import path from 'node:path'
import { revalidatePath } from 'next/cache'
import { logInfo } from '@/lib/activity-log'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { GENERATED_DIRS } from '@/lib/media/paths'
import { REFINE_GUIDE_MAX } from '@/lib/media/refine'
import { formatBytes } from '@/lib/media/spec'
import { isUploadKey, validateBrowserUploads } from '../../lib/media/upload-rules'
import {
  listAssets,
  assetLifecycleError,
  relatedAssetPosts,
  saveUpload,
  type MediaAssetRow,
} from '@/lib/services/media-manager'
import { bindActiveVariantToPendingPosts, invalidateMediaPost } from '@/lib/services/media-bindings'
import type { MediaVariantRow } from '@/lib/services/media-variants'
import { getSettings } from '@/lib/settings'
import type { VariationProgress } from '@/lib/services/variation-queue'
import type { ScanProgress } from '@/lib/services/inbox-scan'

export type ActionResult = { ok: boolean; message: string }
export type UploadResult = ActionResult & {
  files: Array<{ index: number; name: string; ok: boolean; message: string; assetId?: number }>
}

/** 'inbox 다시 스캔' — 시작만 하고 돌아온다. 진행은 scanProgressAction 으로 묻는다 (대량이면 수 분 걸린다). */
export async function scanNow(): Promise<ScanProgress> {
  const { startScan } = await import('@/lib/services/inbox-scan')
  return startScan()
}

/** 스캔 진행. 끝났으면 화면을 다시 그리도록 미디어 경로를 무효화한다 */
export async function scanProgressAction(): Promise<ScanProgress> {
  const { scanProgress } = await import('@/lib/services/inbox-scan')
  const p = scanProgress()
  if (!p.running) revalidatePath('/media')
  return p
}

/** 파일을 고친 뒤 다시 검사한다. 통과하면 게시 대상으로 되돌린다. */
export async function recheckAsset(assetId: number): Promise<ActionResult> {
  const { recheck } = await import('@/lib/services/media-manager')
  const r = await recheck(assetId)
  revalidatePath('/media')
  revalidatePath('/queue')
  revalidatePath('/posts')
  return r
}

/* ── 게시 전 사진 검사 ────────────────────────────────────── */

/** AI 가 잘못 막은 사진을 사람이 되살린다. */
export async function passAsset(assetId: number): Promise<ActionResult> {
  const { approveBlocked } = await import('@/lib/services/media-screener')
  const r = await approveBlocked(assetId)
  revalidatePath('/media')
  return r
}

/**
 * 고른 곳을 모자이크하고 바로 다시 검사한다 (본인 아닌 이름이 읽혀 격리된 사진을 살린다).
 * 검사까지 기다린다 — 장당 10초 남짓이고, 누른 사람이 결과를 바로 봐야 한다.
 */
export async function mosaicAction(assetId: number, rects: unknown): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || assetId <= 0) return { ok: false, message: '사진 번호가 올바르지 않습니다.' }
  const { mosaicAsset } = await import('@/lib/services/media-mosaic')
  const r = await mosaicAsset(assetId, rects)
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
    message: `${r.pending}장 검사를 시작했습니다.`,
  }
}

/** 브라우저 업로드. 여러 파일을 한 번에 받는다. 인물 유무는 폼의 라디오가 정한다. */
export async function uploadMedia(
  _prev: UploadResult | null,
  formData: FormData,
): Promise<UploadResult> {
  const entries = formData.getAll('files')
  const reject = (message: string): UploadResult => ({
    ok: false, message,
    files: entries.map((entry, index) => ({ index, name: entry instanceof File ? entry.name : '', ok: false, message })),
  })
  if (!entries.every((entry): entry is File => entry instanceof File)) return reject('파일 입력이 올바르지 않습니다.')
  const invalid = validateBrowserUploads(entries)
  if (invalid) return reject(invalid)
  const subject = formData.get('subject')
  if (subject !== 'person' && subject !== 'scene') return reject('인물 분류를 선택하세요.')
  let keys: unknown
  try {
    const raw = formData.getAll('upload_keys')
    if (raw.length !== 1 || typeof raw[0] !== 'string') return reject('업로드 요청 키가 필요합니다.')
    keys = JSON.parse(raw[0])
  } catch {
    return reject('업로드 요청 키가 올바르지 않습니다.')
  }
  if (!Array.isArray(keys) || keys.length !== entries.length || !keys.every(isUploadKey) || new Set(keys).size !== keys.length) {
    return reject('파일별 고유 업로드 요청 키가 올바르지 않습니다.')
  }

  const files: UploadResult['files'] = []
  for (const [index, file] of entries.entries()) {
    try {
      const bytes = Buffer.from(await file.arrayBuffer())
      if (bytes.length !== file.size) throw new Error('파일 크기가 변경됐습니다. 다시 선택하세요.')
      const result = await saveUpload(file.name, bytes, subject, { importKey: keys[index] })
      files.push(result.ok
        ? { index, name: file.name, ok: true, message: result.reused ? '이미 저장된 업로드입니다.' : '업로드했습니다.', assetId: result.asset.id }
        : { index, name: file.name, ok: false, message: result.error })
    } catch (error) {
      files.push({ index, name: file.name, ok: false, message: error instanceof Error ? error.message : '업로드 결과를 확인하지 못했습니다. 같은 파일로 재시도하세요.' })
    }
  }
  const saved = files.filter((file) => file.ok).length
  // Cache refresh failure must not discard confirmed per-file outcomes.
  let refreshFailed = false
  if (saved) {
    try { revalidatePath('/media') } catch { refreshFailed = true }
  }
  return {
    ok: saved === files.length,
    message: `${saved}개 업로드 완료${saved < files.length ? `, ${files.length - saved}개 실패. 남은 파일을 재시도하세요.` : '.'}${refreshFailed ? ' 목록을 새로고침하세요.' : ''}`,
    files,
  }
}

/**
 * 변형을 대기열에 넣는다. **즉시 돌아온다.**
 *
 * 예전에는 이 액션 안에서 2분을 기다렸다. 브라우저는 Server Action 을 한 번에 하나씩
 * 보내므로 그 2분 동안 같은 화면의 삭제·분류가 전부 뒤에 줄을 섰다 — "삭제 버튼이 안
 * 된다" 는 제보의 원인이다. 지금은 넣기만 하고, 실행은 variation-queue 가 동시 5장까지
 * 돌린다. 카드는 진행 상황을 폴링해 그린다.
 */
/**
 * 인물 없음 사진을 AI 변형 없이 게시용으로 쓴다 — 메타데이터를 지운 사본을 만들어 바로 등록한다 (몇 초, 비용 없음).
 * 인물 사진은 받지 않는다.
 */
export async function applyOriginalAction(assetId: number): Promise<ActionResult> {
  const blocked = assetLifecycleError(assetId)
  if (blocked) return { ok: false, message: blocked }
  const asset = getDb().prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
  if (!asset) return { ok: false, message: '사진을 찾을 수 없습니다.' }
  const { applyOriginalCopy } = await import('@/lib/services/media-variants')
  const r = await applyOriginalCopy(asset)
  // AI 변형본이 생겼을 때와 같이, 이 사진을 붙인 미게시 글을 새 사본으로 맞춘다
  if (r.status === 'created') {
    getDb().transaction(() => bindActiveVariantToPendingPosts(assetId)).immediate()
    const { organizeAsset } = await import('@/lib/services/media-folders')
    await organizeAsset(assetId).catch(() => 'skipped')
  }
  revalidatePath('/media')
  revalidatePath('/queue')
  if (r.status === 'created') return { ok: true, message: '원본 사본을 게시용으로 등록했습니다. 위치·기기 정보는 지웠습니다.' }
  return { ok: false, message: 'reason' in r && r.reason ? r.reason : '원본 사본을 만들지 못했습니다.' }
}

export async function queueVariation(assetId: number): Promise<ActionResult> {
  const blocked = assetLifecycleError(assetId)
  if (blocked) return { ok: false, message: blocked }
  const settings = getSettings()
  if (!settings.image_variation_enabled) {
    return { ok: false, message: '설정에서 사진 변형이 꺼져 있습니다.' }
  }
  if (!isAzureImageConfigured()) {
    return { ok: false, message: '이미지 API 설정이 비어 있습니다. .env.local 을 확인하세요.' }
  }
  if (!settings.image_variation_prompt.trim()) {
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

/**
 * 등록된 변형본에 사람이 적은 수정 요청만 반영해 새 결과를 만든다. 대기열에 넣고 즉시 돌아온다.
 * 결과는 그 사진의 변형 이력에 쌓이고, 만들어지면 바로 등록된 변형본이 된다.
 */
export async function refineVariation(assetId: number, baseVariantId: number, guide: string): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || !Number.isSafeInteger(baseVariantId) || typeof guide !== 'string') {
    return { ok: false, message: '요청이 올바르지 않습니다.' }
  }
  const text = guide.trim()
  if (!text) return { ok: false, message: '어떻게 고칠지 적어 주세요.' }
  if (text.length > REFINE_GUIDE_MAX) return { ok: false, message: `수정 요청은 ${REFINE_GUIDE_MAX}자까지 적을 수 있습니다.` }
  const blocked = assetLifecycleError(assetId)
  if (blocked) return { ok: false, message: blocked }
  if (!getSettings().image_variation_enabled) return { ok: false, message: '설정에서 사진 변형이 꺼져 있습니다.' }
  if (!isAzureImageConfigured()) {
    return { ok: false, message: '이미지 API 설정이 비어 있습니다. .env.local 을 확인하세요.' }
  }
  const { enqueueVariation } = await import('@/lib/services/variation-queue')
  const r = enqueueVariation(assetId, { force: true, refine: { baseVariantId, guide: text } })
  if (!r.ok) return r
  return {
    ok: true,
    message: r.started
      ? '추가 변형을 시작했습니다 (약 2분).'
      : `대기열에 넣었습니다. 진행 중 ${r.running}장이 끝나면 시작합니다 (대기 ${r.queued}장).`,
  }
}

/** 이 사진의 변형 결과 중 하나를 등록된 변형본으로 고른다. 미게시 글은 새 사진으로 다시 확인받는다. */
export async function selectVariant(assetId: number, variantId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || !Number.isSafeInteger(variantId)) return { ok: false, message: '요청이 올바르지 않습니다.' }
  const db = getDb()
  const variant = db.prepare('SELECT * FROM media_variants WHERE id=? AND asset_id=?').get(variantId, assetId) as
    | MediaVariantRow | undefined
  if (!variant || !GENERATED_DIRS.map((d) => path.resolve(d)).includes(path.dirname(path.resolve(variant.path)))) {
    return { ok: false, message: '변형 결과를 찾을 수 없습니다.' }
  }
  const bytesOk = await fileDigest(variant.path).then((hash) => hash === variant.sha256, () => false)
  if (!bytesOk) return { ok: false, message: '변형 결과 파일이 없거나 바뀌었습니다. 다른 결과를 선택하세요.' }
  const { isVariationQueued } = await import('@/lib/services/variation-queue')
  const result = db.transaction((): ActionResult => {
    const blocked = assetLifecycleError(assetId)
    if (blocked) return { ok: false, message: blocked }
    if (isVariationQueued(assetId)) return { ok: false, message: '변형이 진행 중이거나 대기 중입니다. 끝난 뒤 다시 고르세요.' }
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow
    if (asset.kind !== 'image' || !['inbox', 'reserved'].includes(asset.status)) {
      return { ok: false, message: '이미 사용했거나 현재 상태에서는 변형본을 바꿀 수 없습니다.' }
    }
    const current = db.prepare('SELECT * FROM media_variants WHERE id=? AND asset_id=?').get(variantId, assetId) as
      | MediaVariantRow | undefined
    if (!current || current.path !== variant.path || current.sha256 !== variant.sha256 ||
        current.source_sha256 !== asset.source_sha256) {
      return { ok: false, message: '원본이 바뀌어 이 결과는 쓸 수 없습니다.' }
    }
    if (asset.active_variant_id === variantId) return { ok: true, message: '이미 등록된 변형본입니다.' }
    const changed = db.prepare('UPDATE media_assets SET active_variant_id=?, persona_remake=0 WHERE id=? AND variation_token IS NULL')
      .run(variantId, assetId).changes
    if (changed !== 1) return { ok: false, message: '변형이 진행 중입니다. 끝난 뒤 다시 고르세요.' }
    bindActiveVariantToPendingPosts(assetId)
    logInfo('media', `변형본 변경: ${asset.filename} → 결과 #${variantId}`)
    return { ok: true, message: '이 결과를 변형본으로 등록했습니다.' }
  }).immediate()
  revalidatePath('/media')
  revalidatePath('/queue')
  revalidatePath('/posts')
  return result
}

/**
 * 인물 사진의 지금 변형본을 게시해도 된다고 확인한다 (confirm=false 면 확인 취소).
 * 인물 사진은 이 확인이 있어야만 글에 배정·게시된다. 변형본을 바꾸면 확인이 풀린다.
 */
export async function confirmPersonAction(assetId: number, confirm: boolean): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId)) return { ok: false, message: '요청이 올바르지 않습니다.' }
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
  if (!asset || asset.deleted_at) return { ok: false, message: '사진을 찾을 수 없습니다.' }
  if (asset.kind !== 'image' || asset.subject !== 'person') return { ok: false, message: '인물 사진만 확인합니다.' }
  if (!confirm) {
    db.prepare('UPDATE media_assets SET confirmed_variant_id=NULL WHERE id=?').run(assetId)
    logInfo('media', `인물 사진 확인 취소: #${assetId}`)
  } else {
    if (!asset.active_variant_id) return { ok: false, message: '변형본이 없습니다. 변형본이 생긴 뒤 확인하세요.' }
    if (asset.persona_remake) return { ok: false, message: '페르소나 얼굴로 바꾸기 전 결과입니다. 새로 만든 결과가 나온 뒤 확인하세요. 원본과 비교에서 다른 결과를 고르면 바로 확인할 수 있습니다.' }
    const variant = db.prepare('SELECT * FROM media_variants WHERE id=? AND asset_id=?').get(asset.active_variant_id, assetId) as
      | MediaVariantRow | undefined
    const bytesOk = variant ? await fileDigest(variant.path).then((hash) => hash === variant.sha256, () => false) : false
    if (!bytesOk) return { ok: false, message: '변형본 파일이 없거나 바뀌었습니다. 다시 변형하세요.' }
    // 확인하는 동안 변형본이 바뀌었으면 확인하지 않는다 — 사람이 본 사진과 게시할 사진이 같아야 한다
    const changed = db.prepare('UPDATE media_assets SET confirmed_variant_id=active_variant_id WHERE id=? AND active_variant_id=?')
      .run(assetId, variant!.id).changes
    if (changed !== 1) return { ok: false, message: '변형본이 바뀌었습니다. 화면을 새로고침해 다시 확인하세요.' }
    logInfo('media', `인물 사진 게시 확인: #${assetId} (변형본 #${variant!.id})`)
  }
  revalidatePath('/media')
  revalidatePath('/queue')
  return { ok: true, message: confirm ? '게시해도 되는 사진으로 확인했습니다.' : '확인을 취소했습니다. 이 사진은 게시에 쓰이지 않습니다.' }
}

/** 고른 인물 사진들의 지금 변형본을 한 번에 게시 확인한다. 하나라도 실패하면 그 사진과 이유를 돌려준다. */
export async function confirmPeopleAction(ids: number[]): Promise<ActionResult & { failed: number[] }> {
  const unique = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0)
  if (unique.length === 0 || unique.length > 200) return { ok: false, message: '확인할 사진을 1~200장 고르세요.', failed: unique }
  const failed: number[] = []
  let reason = ''
  for (const id of unique) {
    const r = await confirmPersonAction(id, true)
    if (!r.ok) {
      failed.push(id)
      reason ||= `#${id}: ${r.message}`
    }
  }
  const done = unique.length - failed.length
  return failed.length
    ? { ok: done > 0, message: `${done}장 확인, ${failed.length}장 실패 (${reason})`, failed }
    : { ok: true, message: `${done}장을 게시해도 되는 사진으로 확인했습니다.`, failed }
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

/** Stop selecting this variant; its registered bytes and published references are retained. */
export async function discardVariation(assetId: number): Promise<ActionResult> {
  const db = getDb()
  const result = db.transaction(() => {
    const blocked = assetLifecycleError(assetId)
    if (blocked) return { ok: false, message: blocked }
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow
    for (const post of relatedAssetPosts(assetId)) {
      const hasVariant = db.prepare(`SELECT 1 FROM post_media WHERE post_id=?
        AND (asset_id=? OR (asset_id IS NULL AND local_path=?))
        AND (variant_id IS NOT NULL OR generated_path IS NOT NULL)`).get(post.id, assetId, asset.path)
      if (!hasVariant || !invalidateMediaPost(post.id, '변형본 선택을 해제했습니다. 최종 사진과 본문을 다시 확인하세요.')) continue
      db.prepare(`UPDATE post_media SET variant_id=NULL, generated_path=NULL, media_sha256=source_sha256,
        alt_text=NULL, r2_key=NULL, r2_url=NULL WHERE post_id=?
        AND (asset_id=? OR (asset_id IS NULL AND local_path=?))`).run(post.id, assetId, asset.path)
    }
    db.prepare('UPDATE media_assets SET active_variant_id=NULL WHERE id=?').run(assetId)
    logInfo('media', `변형본 선택 해제: ${asset.filename}. 파일과 게시 기록은 보존합니다.`)
    return { ok: true, message: '변형본 선택을 해제했습니다. 파일은 보존하며, 게시 전 최종 사진과 본문을 다시 확인해야 합니다.' }
  })()
  revalidatePath('/media')
  revalidatePath('/queue')
  revalidatePath('/posts')
  return result
}

/** 삭제함으로 옮기기만 한다(soft delete). Cancellation does not release a still-running variation lease. */
export async function deleteAsset(assetId: number): Promise<ActionResult> {
  const { cancelVariation } = await import('@/lib/services/variation-queue')
  cancelVariation(assetId)
  const { trashAsset } = await import('@/lib/services/media-manager')
  const r = await trashAsset(assetId)
  revalidatePath('/media')
  revalidatePath('/queue')
  revalidatePath('/posts')
  return r
}

/** 격리 사진을 원본까지 바로 지운다 (하나든 격리 전체든). 실패만 알린다 — kept 의 카드는 화면이 되살린다. */
export async function purgeBlockedAction(ids: number[]): Promise<ActionResult & { kept: number[] }> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 5000 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return { ok: false, message: '지울 사진을 확인할 수 없습니다. 화면을 새로고침하세요.', kept: [] }
  }
  const { cancelVariation } = await import('@/lib/services/variation-queue')
  const { purgeBlockedAssets } = await import('@/lib/services/media-manager')
  for (const id of ids) cancelVariation(id)
  const r = await purgeBlockedAssets(ids)
  revalidatePath('/media')
  revalidatePath('/queue')
  revalidatePath('/posts')
  if (!r.kept.length) return { ok: true, message: `${r.purged}개를 완전히 삭제했습니다.`, kept: [] }
  return {
    ok: false,
    message: `${r.purged}개를 완전히 삭제했습니다. ${r.kept.length}개는 ${r.failed ? '파일을 지우지 못했거나 ' : ''}글에 쓰였거나 처리 중이라 남겼습니다.`,
    kept: r.kept,
  }
}

/** 지금 화면에 보이는 사진을 한 번에 삭제함으로 옮긴다. 실패만 알린다 (kept 의 카드는 화면이 되살린다). */
export async function deleteAssetsAction(ids: number[]): Promise<ActionResult & { kept: number[] }> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return { ok: false, message: '지울 사진을 확인할 수 없습니다. 화면을 새로고침하세요.', kept: [] }
  }
  const { cancelVariation } = await import('@/lib/services/variation-queue')
  const { trashAssets } = await import('@/lib/services/media-manager')
  for (const id of ids) cancelVariation(id)
  const r = await trashAssets(ids)
  revalidatePath('/media')
  revalidatePath('/queue')
  revalidatePath('/posts')
  const failed = r.kept.length - r.reserved
  if (!r.kept.length) return { ok: true, message: `${r.deleted}개를 삭제했습니다.`, kept: [] }
  const parts = [r.reserved ? `게시 예정 ${r.reserved}개는 글에 붙어 있어 남겼습니다.` : '', failed ? `${failed}개는 지우지 못했습니다 — ${r.error}` : '']
  return { ok: false, message: `${r.deleted}개를 삭제했습니다. ${parts.filter(Boolean).join(' ')}`, kept: r.kept }
}

/** 삭제함을 비운다. 되돌릴 수 없다. 글에 쓰인 사진은 게시 기록이라 남긴다. */
export async function purgeArchivedAction(): Promise<ActionResult> {
  const { purgeArchivedAssets } = await import('@/lib/services/media-manager')
  const { ok, message } = await purgeArchivedAssets()
  for (const route of ['/media', '/studio']) revalidatePath(route)
  return { ok, message }
}

export async function restoreAssetAction(assetId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || assetId <= 0) return { ok: false, message: '미디어 번호가 올바르지 않습니다.' }
  const { restoreAsset } = await import('@/lib/services/media-manager')
  const result = await restoreAsset(assetId)
  for (const route of ['/media', '/queue', '/posts', '/']) revalidatePath(route)
  return result
}

/** 프로필 사진처럼 글 밖에서 쓴 사진을 게시 후보에서 뺀다. 미디어 → 보관한 사진에 모인다. */
export async function setAsideAction(assetId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || assetId <= 0) return { ok: false, message: '미디어 번호가 올바르지 않습니다.' }
  const { isVariationQueued } = await import('@/lib/services/variation-queue')
  const { setAside } = await import('@/lib/services/media-manager')
  const r = setAside(assetId, isVariationQueued(assetId))
  for (const route of ['/media', '/queue']) revalidatePath(route)
  return r
}

/** 우선 사진 표시·해제 (2026-11-25 사용자) — 사진 글을 쓸 때 이 사진들부터 쓴다 */
export async function setPriorityAction(assetId: number, on: boolean): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || assetId <= 0) return { ok: false, message: '미디어 번호가 올바르지 않습니다.' }
  const { setPriority } = await import('@/lib/services/media-manager')
  const r = setPriority(assetId, on === true)
  revalidatePath('/media')
  return r
}

export async function unsetAsideAction(assetId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(assetId) || assetId <= 0) return { ok: false, message: '미디어 번호가 올바르지 않습니다.' }
  const { unsetAside } = await import('@/lib/services/media-manager')
  const r = unsetAside(assetId)
  for (const route of ['/media', '/queue']) revalidatePath(route)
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
  screen: { running: boolean; remaining: number; total: number; done: number; failed: number; cancelling: boolean; waitingUntil: string | null; stopped: string | null }
}

/**
 * 백그라운드 작업(검사·분류) 진행 상황. 패널이 돌고 있는 동안 1.5초마다 불러
 * "12/255" 를 그리고, 끝난 것을 감지하면 화면을 새로고침한다 — 실행이 요청 밖에서
 * 돌기 때문에 서버가 화면을 밀어 줄 방법이 없어 폴링으로 당겨 온다.
 */
export async function bulkProgress(): Promise<BulkProgress> {
  const { categorizeProgress, countPendingScreen, bulkScreenProgress } = await import(
    '@/lib/services/media-screener'
  )
  return {
    categorize: categorizeProgress(),
    screen: { ...bulkScreenProgress(), remaining: countPendingScreen() },
  }
}

/** 전체 검사 취소 — 지금 보내 둔 몇 장은 끝까지 받고 멈춘다. 검사한 것은 그대로 남는다. */
export async function cancelScreenAll(): Promise<ActionResult> {
  const { cancelBulkScreen } = await import('@/lib/services/media-screener')
  const stopped = cancelBulkScreen()
  revalidatePath('/media')
  return stopped
    ? { ok: true, message: '검사를 멈춥니다. 지금 보내 둔 몇 장만 마저 받고 멈춥니다. 검사한 사진은 그대로 남습니다.' }
    : { ok: true, message: '돌고 있는 검사가 없습니다.' }
}

/** 화면용 요약 — 총 용량은 목록 쿼리로는 안 나오므로 여기서 계산한다. */
export async function assetSummary() {
  const assets = listAssets()
  const bytes = assets.reduce((sum, a) => sum + (a.bytes ?? 0), 0)
  return { count: assets.length, totalSize: formatBytes(bytes) }
}
