import { LinkButton } from './ui'

export function HistoryPager({ page, pages, href, label = '목록 페이지' }: { page: number; pages: number; href: (page: number) => string; label?: string }) {
  if (pages <= 1) return null
  return <nav aria-label={label} className="flex items-center justify-between gap-2">
    {page > 1 ? <LinkButton href={href(page - 1)}>이전</LinkButton> : <span className="text-xs text-muted-foreground">첫 페이지</span>}
    <span className="font-mono text-xs">{page} / {pages}</span>
    {page < pages ? <LinkButton href={href(page + 1)}>다음</LinkButton> : <span className="text-xs text-muted-foreground">마지막 페이지</span>}
  </nav>
}
