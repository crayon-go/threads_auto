// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PhotoLibrary } from '../src/app/media/library'
import { PhotoGrid, type PhotoView } from '../src/app/media/photo-grid'
import { JobPanel } from '../src/app/studio/job-panel'
import type { JobSnapshot } from '../src/lib/services/studio-snapshot'

type Row = { id: number; filename: string; kind: 'image' | 'video'; path: string; source_sha256: string | null }

const mocks = vi.hoisted(() => ({
  rows: [] as Row[],
  sql: [] as string[],
  pages: [] as unknown[][],
  remove: vi.fn(),
  refresh: vi.fn(),
  pollJob: vi.fn(), sendSelectedToInbox: vi.fn(), retryGeneration: vi.fn(),
  preview: vi.fn((file: string) => `/preview${file}`),
}))
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    prepare: (sql: string) => {
      mocks.sql.push(sql)
      return {
        get: () => ({ n: mocks.rows.length }),
        all: (limit: number, offset: number) => { mocks.pages.push([limit, offset]); return mocks.rows.slice(offset, offset + limit) },
      }
    },
  }),
}))
vi.mock('../src/app/media/actions', () => ({ deletePhotosAction: mocks.remove, uploadMedia: vi.fn(), scanNow: vi.fn() }))
vi.mock('../src/app/media/upload-form', () => ({ UploadForm: () => null }))
vi.mock('@/components/dashboard-refresh', () => ({ useDashboardRefresh: () => mocks.refresh }))
vi.mock('@/lib/clients/media-host', () => ({ mediaPreviewUrl: mocks.preview }))
vi.mock('../src/app/studio/actions', () => ({
  pollJob: mocks.pollJob, sendSelectedToInbox: mocks.sendSelectedToInbox, retryGeneration: mocks.retryGeneration,
}))
vi.mock('../src/components/use-studio-status', () => ({ useStudioJobStatus: () => mocks.pollJob }))

const photo = (id: number): Row => ({ id, filename: `p${id}.jpg`, kind: 'image', path: `/synthetic/${id}.jpg`, source_sha256: 'a'.repeat(64) })

beforeEach(() => {
  mocks.rows = []
  mocks.sql = []
  mocks.pages = []
  mocks.remove.mockReset()
  mocks.refresh.mockReset()
  mocks.preview.mockClear()
})
afterEach(cleanup)

it('lists only the photos people uploaded — no person, coupang or deleted rows — 60 a page, newest first (2026-12-13)', async () => {
  mocks.rows = Array.from({ length: 130 }, (_, i) => photo(130 - i))
  render(await PhotoLibrary({ view: 'inbox', page: '2' }))
  expect(screen.getByText('130장')).toBeDefined()
  for (const sql of mocks.sql) {
    expect(sql).toContain('deleted_at IS NULL')
    expect(sql).toContain("category IS NOT 'coupang'")
    expect(sql).toContain("subject IS NOT 'person'")
  }
  expect(mocks.sql.some((sql) => sql.includes('ORDER BY id DESC'))).toBe(true)
  expect(mocks.pages).toEqual([[60, 60]])
  // 원본을 보여 준다 — 변형본이 없다
  expect(mocks.preview).toHaveBeenCalledWith('/synthetic/70.jpg', 480, 'a'.repeat(64))
  expect(screen.getAllByRole('button', { name: /\.jpg 선택$/ })).toHaveLength(60)
  expect(screen.getByText('61–120 / 130장')).toBeDefined()
  // 인물·격리·보관·삭제함·변형·검사 표시가 없다
  for (const gone of ['인물', '격리', '삭제함', '보관', '변형', '검사']) expect(screen.queryByText(new RegExp(gone))).toBeNull()
})

it('clamps a page past the end and shows the empty state when there are no photos', async () => {
  mocks.rows = [photo(1)]
  render(await PhotoLibrary({ view: 'inbox', page: '9' }))
  expect(mocks.pages).toEqual([[60, 0]])
  cleanup()
  mocks.rows = []
  render(await PhotoLibrary({ view: 'inbox' }))
  expect(screen.getByText('사진이 없습니다')).toBeDefined()
})

// 2026-12-14: Threads 에 올라간 사진은 업로드 완료에서 따로 본다. 사진 화면에는 아직 안 올라간 것만
it('splits photos that went up into 업로드 완료, newest upload first, without the upload form', async () => {
  mocks.rows = [photo(1)]
  render(await PhotoLibrary({ view: 'inbox' }))
  expect(mocks.sql.every((sql) => sql.includes("status IN ('inbox','reserved','rejected')"))).toBe(true)
  cleanup()
  mocks.sql = []
  render(await PhotoLibrary({ view: 'uploaded' }))
  expect(screen.getByRole('heading', { name: '업로드 완료' })).toBeDefined()
  for (const sql of mocks.sql) {
    expect(sql).toContain("status='used'")
    expect(sql).toContain('deleted_at IS NULL')
  }
  expect(mocks.sql.some((sql) => sql.includes('ORDER BY used_at DESC'))).toBe(true)
  expect(screen.getByRole('button', { name: 'p1.jpg 선택' })).toBeDefined()
  cleanup()
  mocks.rows = []
  render(await PhotoLibrary({ view: 'uploaded' }))
  expect(screen.getByText('올라간 사진이 없습니다')).toBeDefined()
})

it('selects photos and deletes them at once after a warning that it cannot be undone', async () => {
  const photos: PhotoView[] = [1, 2, 3].map((id) => ({ id, filename: `p${id}.jpg`, kind: 'image', previewUrl: `/p/${id}` }))
  const confirm = vi.spyOn(window, 'confirm')
  render(<PhotoGrid photos={photos} />)
  expect(screen.queryByRole('button', { name: /장 삭제/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'p1.jpg 선택' }))
  fireEvent.click(screen.getByRole('button', { name: 'p3.jpg 선택' }))
  confirm.mockReturnValueOnce(false)
  fireEvent.click(screen.getByRole('button', { name: '2장 삭제' }))
  expect(confirm).toHaveBeenCalledWith('2장을 지울까요? 되돌릴 수 없습니다.')
  expect(mocks.remove).not.toHaveBeenCalled()

  confirm.mockReturnValueOnce(true)
  mocks.remove.mockResolvedValueOnce({ ok: true, message: '2장 삭제했습니다.' })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '2장 삭제' })) })
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith([1, 3])
  expect(screen.getByText('2장 삭제했습니다.')).toBeDefined()
  expect(mocks.refresh).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: /장 삭제/ })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: '이 쪽 전체 선택' }))
  expect(screen.getByRole('button', { name: '3장 삭제' })).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: '선택 해제' }))
  expect(screen.queryByRole('button', { name: /장 삭제/ })).toBeNull()
  confirm.mockRestore()
})

it('keeps failed Studio results downloadable but only enables transfer for a completed job', async () => {
  const snapshot: JobSnapshot = {
    id: 7, status: 'failed', count: 2, error: 'synthetic failure', outputTokens: null,
    outDir: 'media/studio/synthetic', model: 'synthetic', quality: 'high', prompt: 'synthetic',
    createdAt: '2026-01-15T12:00:00Z', startedAt: null, finishedAt: '2026-01-15T12:00:00Z', retryOf: null, canRetry: false,
    source: { name: 'source.jpg', previewUrl: null, fullUrl: null },
    images: [{ id: 11, filename: 'final.jpg', previewUrl: null, fullUrl: null, sent: false }],
    download: { expires: 1234, token: 'synthetic' },
  }
  const onSnapshots = vi.fn()
  const onCreated = vi.fn()
  mocks.pollJob.mockResolvedValue(snapshot)
  const view = render(<JobPanel jobId={7} initialSnapshot={snapshot} onSnapshots={onSnapshots} onCreated={onCreated} />)
  await act(async () => {})
  const send = screen.getByRole('button', { name: '미디어로 보내기 (1장)' }) as HTMLButtonElement
  expect(send.disabled).toBe(true)
  fireEvent.click(send)
  expect(mocks.sendSelectedToInbox).not.toHaveBeenCalled()
  expect(screen.getByRole('link', { name: '내려받기' }).getAttribute('href')).toContain('ids=11')
  expect(screen.getByText(/실패한 생성의 이미지는 미디어로 보낼 수 없습니다/)).toBeDefined()

  const done = { ...snapshot, status: 'done' as const, error: null }
  mocks.pollJob.mockResolvedValue(done)
  mocks.sendSelectedToInbox.mockResolvedValue({ ok: true, sentIds: [11], message: '전송 확인' })
  view.rerender(<JobPanel key="done" jobId={7} initialSnapshot={done} onSnapshots={onSnapshots} onCreated={onCreated} />)
  await act(async () => {})
  expect((screen.getByRole('button', { name: '미디어로 보내기 (1장)' }) as HTMLButtonElement).disabled).toBe(false)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '미디어로 보내기 (1장)' })) })
  expect(mocks.sendSelectedToInbox).toHaveBeenCalledExactlyOnceWith([11])
  expect(mocks.retryGeneration).not.toHaveBeenCalled()
})
