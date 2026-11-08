import Link from 'next/link'
import { ShoppingBag } from 'lucide-react'
import { COUPANG_DISCLOSURE, type CoupangCardInfo } from '@/lib/coupang/posts'

/** 승인 큐 카드 위에 붙는 쿠팡글 정보 — 고른 상품과, 올라간 뒤 이어쓰기로 달릴 문구 */
export function CoupangContext({ info, empty }: { info: CoupangCardInfo | undefined; empty: boolean }) {
  return (
    <div className="mb-2 rounded-[var(--radius-md)] border border-border bg-muted p-2 text-xs">
      <p className="mb-1 flex items-center gap-1.5 font-semibold text-foreground">
        <ShoppingBag size={14} aria-hidden />
        쿠팡글
        <Link href="/coupang" className="ml-auto font-normal text-primary underline">쿠팡 파트너스</Link>
      </p>
      {empty || !info ? (
        <p className="text-muted-foreground">예정 시각 30분 전에 상품을 고르고 글을 씁니다.</p>
      ) : (
        <>
          <p className="break-words text-foreground">{info.title}</p>
          <p className="tnum text-muted-foreground">
            {info.price !== null ? `${info.price.toLocaleString('ko-KR')}원` : ''}
            {info.rating !== null ? ` · 평점 ${info.rating}` : ''}
            {info.reviews !== null ? ` · 리뷰 ${info.reviews.toLocaleString('ko-KR')}개` : ''}
          </p>
          {info.reason ? <p className="mt-1 text-muted-foreground">{info.reason}</p> : null}
          <div className="mt-1.5 border-l-2 border-border pl-2 text-muted-foreground">
            <p>게시 직후 이어쓰기로 달립니다:</p>
            <p className="text-foreground">{COUPANG_DISCLOSURE}</p>
            {info.url ? <a href={info.url} target="_blank" rel="noreferrer noopener" className="break-all text-primary underline">{info.url}</a> : null}
          </div>
        </>
      )}
    </div>
  )
}
