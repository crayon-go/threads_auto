'use client'

import { useState } from 'react'
import { ImageOff } from 'lucide-react'
import { commentMediaLabel, hasCommentMedia } from '@/lib/comment-media'

/**
 * 댓글에 단 사진·영상 썸네일. 누르면 Threads 에서 댓글을 연다.
 *
 * 주소는 Threads CDN 이라 시간이 지나면 만료된다 — 깨지면 빈 칸 대신 그렇다고 알려 준다.
 * 여러 장 사진은 API 가 장별 주소를 주지 않아 종류만 보여 준다.
 */
export function CommentMedia({ mediaType, mediaUrl, href }: { mediaType: string | null | undefined; mediaUrl: string | null | undefined; href: string | null }) {
  const [broken, setBroken] = useState(false)
  if (!hasCommentMedia(mediaType)) return null
  const label = commentMediaLabel(mediaType)!
  if (!mediaUrl || broken) {
    return (
      <p className="mt-1.5 flex items-center gap-1 text-xs text-muted-foreground">
        <ImageOff size={14} aria-hidden />
        {label}이 함께 있습니다{broken ? ' (미리보기가 만료됐습니다)' : ''}.
        {href ? <a href={href} target="_blank" rel="noreferrer noopener" className="text-primary underline">Threads에서 보기</a> : null}
      </p>
    )
  }
  const image = (
    /* eslint-disable-next-line @next/next/no-img-element -- Threads CDN 의 만료 URL 이라 next/image 최적화가 무의미하다 */
    <img
      src={mediaUrl}
      alt={`댓글에 단 ${label}`}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
      className="max-h-48 max-w-full rounded-[var(--radius-md)] border border-border object-contain"
    />
  )
  return (
    <div className="mt-1.5 flex flex-col items-start gap-0.5">
      {href ? <a href={href} target="_blank" rel="noreferrer noopener" title="Threads에서 댓글을 엽니다">{image}</a> : image}
      {mediaType === 'VIDEO' ? <span className="text-xs text-muted-foreground">영상 썸네일</span> : null}
    </div>
  )
}
