import Link from 'next/link'
import { CheckCircle2, Images } from 'lucide-react'
import { Card, EmptyState, PageHeader } from '@/components/ui'
import { mediaPreviewUrl } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { LIBRARY_WHERE } from '@/lib/services/media-counts'
import { PhotoGrid, type PhotoView } from './photo-grid'
import { UploadForm } from './upload-form'

const PAGE_SIZE = 60

/** 사진 목록 — 올리기·보기·지우기만 한다 (2026-12-14 사용자). 인물·보관·격리·삭제함·변형·분류·검사·모자이크는 없앴다 */
const VIEWS = {
  inbox: { title: '사진', href: '/media', icon: Images, empty: '사진이 없습니다', emptyHint: '위에서 올리거나 media/inbox 폴더에 넣으세요.' },
  uploaded: { title: '업로드 완료', href: '/uploaded', icon: CheckCircle2, empty: '올라간 사진이 없습니다', emptyHint: '글에 쓰여 Threads 에 올라간 사진이 여기로 옵니다.' },
} as const

export async function PhotoLibrary({ view, page: pageParam }: { view: keyof typeof VIEWS; page?: string }) {
  const meta = VIEWS[view]
  const db = getDb()
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM media_assets WHERE ${LIBRARY_WHERE[view]}`).get() as { n: number }).n
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const requested = Number(pageParam)
  const page = Number.isSafeInteger(requested) && requested >= 1 ? Math.min(requested, pageCount) : 1
  const rows = db.prepare(`SELECT id, filename, kind, path, source_sha256 FROM media_assets WHERE ${LIBRARY_WHERE[view]}
    ORDER BY ${view === 'uploaded' ? 'used_at DESC, ' : ''}id DESC LIMIT ? OFFSET ?`)
    .all(PAGE_SIZE, (page - 1) * PAGE_SIZE) as { id: number; filename: string; kind: 'image' | 'video'; path: string; source_sha256: string | null }[]
  const photos: PhotoView[] = rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    kind: r.kind,
    previewUrl: mediaPreviewUrl(r.path, r.kind === 'image' ? 480 : undefined, r.source_sha256 ?? undefined),
  }))

  return (
    <>
      <PageHeader title={meta.title} description={`${total}장`} />
      <div className="flex flex-col gap-3">
        {view === 'inbox' ? <Card><UploadForm /></Card> : null}
        <Card>
          {photos.length === 0 ? (
            <EmptyState icon={meta.icon} title={meta.empty} description={meta.emptyHint} />
          ) : (
            <>
              <PhotoGrid key={page} photos={photos} />
              {pageCount > 1 ? <Pager href={meta.href} page={page} pageCount={pageCount} total={total} /> : null}
            </>
          )}
        </Card>
      </div>
    </>
  )
}

/** 쪽 번호. 지금 쪽 앞뒤 2쪽과 처음·끝만 보여 준다 */
function Pager({ href: base, page, pageCount, total }: { href: string; page: number; pageCount: number; total: number }) {
  const href = (n: number) => n === 1 ? base : `${base}?page=${n}`
  const near = new Set([1, pageCount, page - 2, page - 1, page, page + 1, page + 2].filter((n) => n >= 1 && n <= pageCount))
  const pages = [...near].sort((a, b) => a - b)
  const cell = 'tnum inline-flex min-h-[44px] min-w-[36px] items-center justify-center rounded-[var(--radius-md)] border px-2 text-sm font-semibold md:min-h-[32px]'
  const from = (page - 1) * PAGE_SIZE + 1
  return (
    <nav aria-label="쪽" className="mt-3 flex flex-wrap items-center justify-center gap-1">
      {page > 1 ? <Link href={href(page - 1)} className={`${cell} border-border hover:bg-muted`}>이전</Link> : null}
      {pages.map((n, i) => (
        <span key={n} className="contents">
          {i > 0 && n - pages[i - 1] > 1 ? <span aria-hidden className="px-1 text-muted-foreground">…</span> : null}
          <Link href={href(n)} aria-current={n === page ? 'page' : undefined}
            className={`${cell} ${n === page ? 'border-foreground bg-foreground text-background' : 'border-border hover:bg-muted'}`}>
            {n}
          </Link>
        </span>
      ))}
      {page < pageCount ? <Link href={href(page + 1)} className={`${cell} border-border hover:bg-muted`}>다음</Link> : null}
      <span className="tnum ml-2 text-xs text-muted-foreground">{from}–{Math.min(page * PAGE_SIZE, total)} / {total}장</span>
    </nav>
  )
}
