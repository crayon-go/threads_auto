import { PhotoLibrary } from '../media/library'

export const dynamic = 'force-dynamic'

/** 업로드 완료 — Threads 에 올라가 media/uploaded 로 옮긴 사진 (2026-12-14 사용자) */
export default async function UploadedPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  return <PhotoLibrary view="uploaded" page={(await searchParams).page} />
}
