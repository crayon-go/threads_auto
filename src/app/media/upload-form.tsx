'use client'

import { useRef, useState, useTransition } from 'react'
import { RefreshCw, Upload } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button } from '@/components/button'
import { Field } from '@/components/form'
import { validateBrowserUploads } from '@/lib/media/upload-rules'
import { scanNow, uploadMedia, type ActionResult, type UploadResult } from './actions'

export function UploadForm() {
  const [state, setState] = useState<UploadResult | null>(null)
  const [scanResult, setScanResult] = useState<ActionResult | null>(null)
  const [scanning, startScan] = useTransition()
  const [sending, startUpload] = useTransition()
  const [files, setFiles] = useState<File[]>([])
  const [subject, setSubject] = useState<'scene' | 'person'>('scene')
  const [retry, setRetry] = useState<{ subject: 'scene' | 'person'; unknown: boolean } | null>(null)
  const keys = useRef(new Map<File, string>())
  const busy = useRef(false)

  // 마지막 동작의 결과만 보여 준다
  const shown = scanResult ?? state

  return (
    <div className="flex flex-col gap-3">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (busy.current) return
          setScanResult(null)
          setState(null)
          const invalid = validateBrowserUploads(files)
          if (invalid) {
            setState({ ok: false, message: invalid, files: [] })
            return
          }
          const submitted = [...files]
          const submittedSubject = retry?.subject ?? subject
          setRetry({ subject: submittedSubject, unknown: retry?.unknown ?? false })
          busy.current = true
          startUpload(async () => {
            try {
              const fd = new FormData()
              submitted.forEach((file) => fd.append('files', file))
              fd.set('subject', submittedSubject)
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
              setRetry({ subject: submittedSubject, unknown: true })
              setState({ ok: false, message: '업로드 결과를 확인하지 못했습니다. 선택한 파일과 분류는 유지됩니다. 그대로 재시도하면 중복 저장되지 않습니다.', files: [] })
            } finally {
              busy.current = false
            }
          })
        }}
        className="flex flex-col gap-2"
      >
        <Field
          label="사진·비디오 추가"
          htmlFor="files"
          hint="JPG·PNG / MP4·MOV. 브라우저는 파일당 20MB, 총 40MB, 최대 20개이며 원본을 그대로 보관합니다. 큰 비디오(1GB, 5분 이내)는 Finder로 media/inbox(인물 없음) 또는 media/inbox_person(인물 있음)에 넣고 스캔하세요."
        >
          <input
            id="files"
            name="files"
            type="file"
            multiple
            accept=".jpg,.jpeg,.png,.mp4,.mov"
            disabled={sending || scanning}
            onChange={(event) => {
              if (busy.current) return
              const added = Array.from(event.target.files ?? [])
              added.forEach((file) => keys.current.set(file, crypto.randomUUID()))
              setFiles((current) => [...current, ...added])
              setState(null)
              setScanResult(null)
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
                <Button type="button" size="sm" variant="ghost" disabled={sending || scanning}
                  aria-label={`${file.name} 선택 제거`}
                  onClick={() => {
                    if (busy.current) return
                    setFiles((current) => current.filter((selected) => selected !== file))
                    keys.current.delete(file)
                    if (files.length === 1) setRetry(null)
                    setState(null)
                    setScanResult(null)
                  }}>제거</Button>
              </li>
            ))}
          </ul>
        ) : null}

        {retry ? (
          <p className="text-xs text-muted-foreground">
            {retry.unknown ? '저장 여부가 확인되지 않은 업로드가 있습니다. ' : '재시도할 파일이 남아 있습니다. '}
            중복 저장을 막기 위해 처음 제출한 분류로 재시도합니다. 분류는 업로드 확인 후 미디어 목록에서 변경하세요.
            선택 제거는 재시도를 포기할 뿐, 이미 저장된 파일을 삭제하지 않습니다.
          </p>
        ) : null}

        <fieldset disabled={sending || scanning || retry !== null} className="flex flex-wrap items-center gap-3">
          <legend className="sr-only">인물 유무</legend>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input type="radio" name="subject" value="scene" checked={subject === 'scene'} onChange={() => { if (!busy.current && !retry) setSubject('scene') }} className="accent-foreground" />
            인물 없음 (사물·풍경 등)
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm">
            <input type="radio" name="subject" value="person" checked={subject === 'person'} onChange={() => { if (!busy.current && !retry) setSubject('person') }} className="accent-foreground" />
            인물 있음 (셀카 등)
          </label>
        </fieldset>

        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" icon={Upload} disabled={sending || scanning || files.length === 0}>
            {sending ? '업로드 중...' : '업로드'}
          </Button>
          <Button
            type="button"
            icon={RefreshCw}
            disabled={sending || scanning}
            onClick={() => {
              if (busy.current) return
              busy.current = true
              setState(null)
              setScanResult(null)
              startScan(async () => {
                try { setScanResult(await scanNow()) }
                catch { setScanResult({ ok: false, message: '스캔 결과를 확인하지 못했습니다. 다시 시도하세요.' }) }
                finally { busy.current = false }
              })
            }}
          >
            {scanning ? '스캔 중...' : 'inbox 다시 스캔'}
          </Button>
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
