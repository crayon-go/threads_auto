/** Browser-safe upload limits; the action body also needs multipart overhead. */
export const BROWSER_UPLOAD_MAX_FILE_BYTES = 20 * 1024 * 1024
export const BROWSER_UPLOAD_MAX_TOTAL_BYTES = 40 * 1024 * 1024
export const BROWSER_UPLOAD_MAX_FILES = 20
export const SERVER_ACTION_BODY_SIZE = '48mb'

export function isUploadKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export function validateBrowserUploads(
  files: { name: string; size: number }[],
  opts: { imagesOnly?: boolean } = {},
): string | null {
  if (files.length === 0) return '파일을 선택하세요.'
  if (files.length > BROWSER_UPLOAD_MAX_FILES) return '한 번에 20개까지 업로드할 수 있습니다.'
  let total = 0
  for (const file of files) {
    if (!file.name || /[\\/\x00-\x1f\x7f]/.test(file.name)) return '파일 이름이 올바르지 않습니다.'
    const allowed = opts.imagesOnly ? /\.(jpe?g|png)$/i : /\.(jpe?g|png|mp4|mov)$/i
    if (!allowed.test(file.name)) return `${file.name}: ${opts.imagesOnly ? 'JPG/PNG' : 'JPG/PNG/MP4/MOV'} 만 올릴 수 있습니다.`
    if (!Number.isSafeInteger(file.size) || file.size <= 0) return `${file.name}: 비어 있거나 크기가 올바르지 않은 파일입니다.`
    if (file.size > BROWSER_UPLOAD_MAX_FILE_BYTES) {
      return `${file.name}: 브라우저에서는 파일당 20MB까지 가능합니다. 큰 비디오는 Finder로 media/inbox 또는 media/inbox_person에 넣고 스캔하세요.`
    }
    total += file.size
  }
  return total > BROWSER_UPLOAD_MAX_TOTAL_BYTES ? '한 번에 총 40MB까지 업로드할 수 있습니다. 파일을 나누어 올려 주세요.' : null
}
