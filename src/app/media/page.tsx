import { PhotoLibrary } from './library'

export const dynamic = 'force-dynamic'

/** 사진 — media/inbox 의 아직 안 올라간 사진 (2026-12-14 사용자) */
export default async function MediaPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  return <PhotoLibrary view="inbox" page={(await searchParams).page} />
}
