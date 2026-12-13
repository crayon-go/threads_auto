'use client'

import { useRef, useState, useTransition } from 'react'
import { Upload } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { Field } from '@/components/form'
import { validateBrowserUploads } from '@/lib/media/upload-rules'
import { uploadMedia, type UploadResult } from './actions'
import { ScanButton } from './scan-button'

export function UploadForm() {
  const [state, setState] = useState<UploadResult | null>(null)
  const [sending, startUpload] = useTransition()
  const [files, setFiles] = useState<File[]>([])
  const [retry, setRetry] = useState<{ unknown: boolean } | null>(null)
  const keys = useRef(new Map<File, string>())
  const busy = useRef(false)

  // 업로드 결과. 스캔 결과는 ScanButton 이 따로 보여 준다
  const shown = state

  return (
    <div className="flex flex-col gap-3">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (busy.current) return
          setState(null)
          const invalid = validateBrowserUploads(files)
          if (invalid) {
            setState({ ok: false, message: invalid, files: [] })
            return
          }
          const submitted = [...files]
          setRetry({ unknown: retry?.unknown ?? false })
          busy.current = true
          startUpload(async () => {
            try {
              const fd = new FormData()
              submitted.forEach((file) => fd.append('files', file))
              fd.set('upload_keys', JSON.stringify(submitted.map((file) => keys.current.get(file))))
              const result = await uploadMedia(null, fd)
              const succeeded = new Set(result.files.filter((file) => file.ok
                && Number.isSafeInteger(file.index) && file.index >= 0
                && submitted[file.index]?.name === file.name
                && Number.isSafeInteger(file.assetId) && file.assetId! > 0)
                .map((file) => submitted[file.index]))
              setFiles((current) => current.filter((file) => !succeeded.has(file)))
              succeeded.forEach((file) => keys.current.delete(file))
              if (succeeded.size === submitted.length) setRetry(null)
              setState(result)
            } catch {
              setRetry({ unknown: true })
              setState({ ok: false, message: '업로드 결과를 확인하지 못했습니다. 선택한 파일은 유지됩니다. 그대로 재시도하면 중복 저장되지 않습니다.', files: [] })
            } finally {
              busy.current = false
            }
          })
        }}
        className="flex flex-col gap-2"
      >
        <Field
          label="사진 추가"
          htmlFor="files"
          hint="JPG·PNG / MP4·MOV · 파일당 20MB, 최대 20개. 큰 영상은 폴더에 직접 넣으세요."
        >
          <input
            id="files"
            name="files"
            type="file"
            multiple
            accept=".jpg,.jpeg,.png,.mp4,.mov"
            disabled={sending}
            onChange={(event) => {
              if (busy.current) return
              const added = Array.from(event.target.files ?? [])
              added.forEach((file) => keys.current.set(file, crypto.randomUUID()))
              setFiles((current) => [...current, ...added])
              setState(null)
              event.target.value = ''
            }}
            className="w-full cursor-pointer rounded-[var(--radius-md)] border border-border bg-card px-2.5 py-2 text-[15px] file:mr-2 file:cursor-pointer file:rounded-[var(--radius-sm)] file:border-0 file:bg-muted file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-foreground"
          />
        </Field>

        {files.length > 0 ? (
          <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
            {files.map((file) => (
              <li key={keys.current.get(file)} className="flex items-center justify-between gap-2">
                <span className="min-w-0 break-all font-mono">{file.name}</span>
                <Button type="button" size="sm" variant="ghost" disabled={sending}
                  aria-label={`${file.name} 선택 제거`}
                  onClick={() => {
                    if (busy.current) return
                    setFiles((current) => current.filter((selected) => selected !== file))
                    keys.current.delete(file)
                    if (files.length === 1) setRetry(null)
                    setState(null)
                        }}>제거</Button>
              </li>
            ))}
          </ul>
        ) : null}

        {retry ? (
          <p className="text-xs text-muted-foreground">
            {retry.unknown ? '저장 여부가 확인되지 않은 업로드가 있습니다. ' : '재시도할 파일이 남아 있습니다. '}
            선택 제거는 재시도를 포기할 뿐, 이미 저장된 파일을 삭제하지 않습니다.
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" icon={Upload} disabled={sending || files.length === 0}>
            {sending ? '업로드 중...' : '업로드'}
          </Button>
          <ScanButton disabled={sending} onStart={() => setState(null)} />
        </div>
      </form>

      {shown ? (
        <Alert tone={shown.ok ? 'success' : 'danger'}>
          <p role="status">{shown.message}</p>
          {state?.files.some((file) => !file.ok) ? (
            <ul className="mt-1 text-xs">
              {state.files.filter((file) => !file.ok).map((file) => (
                <li key={file.index} className="break-all">{file.name}: {file.message}</li>
              ))}
            </ul>
          ) : null}
        </Alert>
      ) : null}
    </div>
  )
}
