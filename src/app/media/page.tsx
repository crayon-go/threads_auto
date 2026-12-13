import Link from 'next/link'
import { Images } from 'lucide-react'
import { Card, EmptyState, PageHeader } from '@/components/ui'
import { mediaPreviewUrl } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { PhotoGrid, type PhotoView } from './photo-grid'
import { UploadForm } from './upload-form'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 60

/**
 * 사진 메뉴 (2026-12-13 사용자): 올린 사진을 보고 지우기만 한다.
 * 인물·보관·격리·삭제함·변형·AI 분류·검사·게시 사용 표시는 없앴다. 사진은 올린 그대로(메타데이터만 지운 사본) 게시에 쓴다.
 */
const LIBRARY_SQL = `FROM media_assets WHERE deleted_at IS NULL AND category IS NOT 'coupang' AND subject IS NOT 'person'`

export default async function MediaPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const params = await searchParams
  const db = getDb()
  const total = (db.prepare(`SELECT COUNT(*) AS n ${LIBRARY_SQL}`).get() as { n: number }).n
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const requested = Number(params.page)
  const page = Number.isSafeInteger(requested) && requested >= 1 ? Math.min(requested, pageCount) : 1
  const rows = db.prepare(`SELECT id, filename, kind, path, source_sha256 ${LIBRARY_SQL} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(PAGE_SIZE, (page - 1) * PAGE_SIZE) as { id: number; filename: string; kind: 'image' | 'video'; path: string; source_sha256: string | null }[]
  const photos: PhotoView[] = rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    kind: r.kind,
    previewUrl: mediaPreviewUrl(r.path, r.kind === 'image' ? 480 : undefined, r.source_sha256 ?? undefined),
  }))

  return (
    <>
      <PageHeader title="사진" description={`${total}장`} />
      <div className="flex flex-col gap-3">
        <Card>
          <UploadForm />
        </Card>
        <Card>
          {photos.length === 0 ? (
            <EmptyState icon={Images} title="사진이 없습니다" description="위에서 올리거나 media/inbox 폴더에 넣으세요." />
          ) : (
            <>
              <PhotoGrid key={page} photos={photos} />
              {pageCount > 1 ? <Pager page={page} pageCount={pageCount} total={total} /> : null}
            </>
          )}
        </Card>
      </div>
    </>
  )
}

/** 쪽 번호. 지금 쪽 앞뒤 2쪽과 처음·끝만 보여 준다 */
function Pager({ page, pageCount, total }: { page: number; pageCount: number; total: number }) {
  const href = (n: number) => n === 1 ? '/media' : `/media?page=${n}`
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
