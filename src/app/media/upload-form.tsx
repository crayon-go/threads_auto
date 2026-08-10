'use client'

import { useActionState, useRef, useState, useTransition } from 'react'
import { RefreshCw, Upload } from 'lucide-react'
import { Alert } from '@/components/ui'
import { Button, SubmitButton } from '@/components/button'
import { Field } from '@/components/form'
import { scanNow, uploadMedia, type ActionResult } from './actions'

export function UploadForm() {
  const [state, action] = useActionState<ActionResult | null, FormData>(uploadMedia, null)
  const [scanResult, setScanResult] = useState<ActionResult | null>(null)
  const [scanning, startScan] = useTransition()
  const [names, setNames] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  // 마지막 동작의 결과만 보여 준다
  const shown = scanResult ?? state

  return (
    <div className="flex flex-col gap-3">
      <form
        action={(fd) => {
          setScanResult(null)
          setNames([])
          action(fd)
          inputRef.current?.form?.reset()
        }}
        className="flex flex-col gap-2"
      >
        <Field
          label="사진·비디오 추가"
          htmlFor="files"
          hint="JPG·PNG(8MB 이하로 자동 축소) / MP4·MOV(1GB, 5분 이내). Finder 로 media/inbox 에 직접 넣어도 됩니다."
        >
          <input
            ref={inputRef}
            id="files"
            name="files"
            type="file"
            multiple
            accept=".jpg,.jpeg,.png,.mp4,.mov"
            onChange={(e) => setNames(Array.from(e.target.files ?? []).map((f) => f.name))}
            className="w-full cursor-pointer rounded-[var(--radius-md)] border border-border bg-card px-2.5 py-2 text-[15px] file:mr-2 file:cursor-pointer file:rounded-[var(--radius-sm)] file:border-0 file:bg-muted file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-foreground"
          />
        </Field>

        {names.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            선택: <span className="font-mono">{names.join(', ')}</span>
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <SubmitButton icon={Upload}>업로드</SubmitButton>
          <Button
            type="button"
            icon={RefreshCw}
            loading={scanning}
            onClick={() => startScan(async () => setScanResult(await scanNow()))}
          >
            inbox 다시 스캔
          </Button>
        </div>
      </form>

      {shown ? (
        <Alert tone={shown.ok ? 'success' : 'danger'}>{shown.message}</Alert>
      ) : null}
    </div>
  )
}
