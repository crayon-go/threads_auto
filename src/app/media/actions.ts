'use server'

import { revalidatePath } from 'next/cache'
import { isUploadKey, validateBrowserUploads } from '../../lib/media/upload-rules'
import { deletePhotos, saveUpload } from '@/lib/services/media-manager'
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

/** 브라우저 업로드. 여러 파일을 한 번에 받는다. 사진은 모두 인물 없는 사진으로 받는다 (2026-12-13 사용자). */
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
      const result = await saveUpload(file.name, bytes, 'scene', { importKey: keys[index] })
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

/** 고른 사진을 바로 지운다 (삭제함 없음, 되돌릴 수 없음) */
export async function deletePhotosAction(ids: number[]): Promise<ActionResult> {
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return { ok: false, message: '지울 사진을 고르세요.' }
  }
  const r = await deletePhotos(ids)
  revalidatePath('/media')
  revalidatePath('/uploaded')
  revalidatePath('/queue')
  return r.kept
    ? { ok: r.deleted > 0, message: `${r.deleted}장 삭제. ${r.kept}장은 게시 예정 글에 붙어 있거나 처리 중이라 남겼습니다.` }
    : { ok: true, message: `${r.deleted}장 삭제했습니다.` }
}
