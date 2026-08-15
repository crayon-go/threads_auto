'use client'

import { Badge } from '@/components/ui'
import type { JobSnapshot } from './actions'

/**
 * 결과 갤러리 앞에 붙는 원본 타일.
 *
 * 원본을 같이 보여 주는 이유: 이 화면의 목적은 "다른 사람이 찍은 것처럼 보이는가" 를
 * 사람이 판단하는 것이다. 원본이 화면에 없으면 무엇이 어떻게 달라졌는지 알 수 없어서
 * 고를 근거가 없다. 결과와 같은 크기·같은 줄에 두어 눈으로 바로 대조할 수 있게 한다.
 *
 * 체크박스가 없는 것은 의도다 — 원본은 내려받거나 미디어로 보낼 대상이 아니다.
 */
export function SourceTile({ source, compact = false }: { source: JobSnapshot['source']; compact?: boolean }) {
  return (
    <li>
      <div className="flex flex-col overflow-hidden rounded-[var(--radius-md)] border-2 border-dashed border-border">
        <span className="relative block aspect-square bg-muted">
          {source.previewUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element -- 서명 URL, 크기 가변 */
            <img
              src={source.previewUrl}
              alt={`원본 ${source.name}`}
              className="h-full w-full object-cover"
            />
          ) : (
            <span className="flex h-full items-center justify-center px-2 text-center text-xs text-muted-foreground">
              원본 파일이 없습니다
            </span>
          )}
          <span className={compact ? 'absolute top-1 left-1' : 'absolute top-1.5 left-1.5'}>
            <Badge tone="neutral">원본</Badge>
          </span>
        </span>
        <span className={compact ? 'block p-1.5' : 'block p-2'}>
          <span
            className={`block truncate font-mono text-muted-foreground ${compact ? 'text-[13px]' : 'text-xs'}`}
            title={source.name}
          >
            {source.name}
          </span>
        </span>
      </div>
    </li>
  )
}
