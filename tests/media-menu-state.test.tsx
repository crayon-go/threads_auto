// @vitest-environment jsdom

import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import MediaPage from '../src/app/media/page'
import { AssetCard, type AssetView } from '../src/app/media/asset-card'
import { queueVariation, screenNow } from '../src/app/media/actions'
import { JobPanel } from '../src/app/studio/job-panel'
import type { JobSnapshot } from '../src/app/studio/actions'
import type { MediaAssetRow } from '../src/lib/services/media-manager'

const mocks = vi.hoisted(() => ({
  settings: { image_variation_enabled: true, image_variation_prompt: 'synthetic prompt', media_screen_enabled: true },
  azure: vi.fn(() => true),
  assets: vi.fn<() => Partial<MediaAssetRow>[]>(() => []),
  enqueue: vi.fn(() => ({ ok: true, started: false, running: 0, queued: 1 })),
  recheck: vi.fn(async () => ({ ok: true, message: '파일 규격을 다시 검사했습니다.' })),
  pollJob: vi.fn(), sendSelectedToInbox: vi.fn(), retryGeneration: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ getDb: () => ({ prepare: () => ({ get: () => ({ n: 0 }), all: () => [] }) }) }))
vi.mock('@/lib/settings', () => ({ getSettings: () => mocks.settings }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn() }))
vi.mock('@/lib/services/media-bindings', () => ({ invalidateMediaPost: vi.fn() }))
vi.mock('@/lib/clients/azure-image', () => ({ isAzureImageConfigured: mocks.azure }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true }))
vi.mock('@/lib/clients/media-host', () => ({ mediaPreviewUrl: () => '/synthetic/preview' }))
vi.mock('@/lib/media/categories', () => import('../src/lib/media/categories'))
vi.mock('@/lib/media/spec', () => import('../src/lib/media/spec'))
vi.mock('@/lib/services/media-manager', () => ({
  listAssets: mocks.assets, MAX_VARIATION_ATTEMPTS: 3, assetLifecycleError: () => null, recheck: mocks.recheck,
}))
vi.mock('@/lib/services/media-screener', () => ({
  countUncategorized: () => 0, isBulkCategorizeRunning: () => false, isBulkScreenRunning: () => false,
  screenFlagLabels: () => [], rescreenAsset: async () => ({ state: 'passed' }),
}))
vi.mock('@/lib/services/variation-queue', () => ({ enqueueVariation: mocks.enqueue, variationProgress: () => ({}) }))
vi.mock('../src/app/media/screen-panel', () => ({ ScreenPanel: () => null }))
vi.mock('../src/app/media/upload-form', () => ({ UploadForm: () => null }))
vi.mock('../src/app/media/variation-tracker', () => ({
  VariationBar: () => null, VariationTracker: ({ children }: { children: ReactNode }) => children,
  useVariationJob: () => ({ job: null, recent: null, refresh: vi.fn() }),
}))
vi.mock('../src/app/studio/actions', () => ({
  pollJob: mocks.pollJob, sendSelectedToInbox: mocks.sendSelectedToInbox, retryGeneration: mocks.retryGeneration,
}))

const asset: AssetView = {
  id: 1, filename: 'synthetic.jpg', kind: 'image', status: 'inbox', size: '1 KB', when: '방금',
  screen: 'passed', screenReason: null, screenFlags: [], subject: 'scene', category: 'landscape', categoryLabel: '풍경',
  note: null, previewUrl: '/synthetic/source', fullUrl: '/synthetic/source', variationUrl: null,
  variationThumbUrl: null, variationError: null, variationGaveUp: false, usedByPostId: null,
}
const row: Partial<MediaAssetRow> = {
  id: 1, filename: asset.filename, kind: 'image', status: 'inbox', path: '/synthetic/source',
  bytes: 1024, screen_state: 'passed', subject: 'scene', category: 'landscape', note: null,
  variation_attempts: 0, created_at: '2026-01-15T12:00:00Z', used_at: null,
}

beforeEach(() => {
  mocks.settings.image_variation_enabled = true
  mocks.settings.image_variation_prompt = 'synthetic prompt'
  mocks.azure.mockReturnValue(true)
  mocks.assets.mockReturnValue([row])
})
afterEach(cleanup)

it('labels screening separately from publication readiness for a photo without a variant', async () => {
  render(await MediaPage({ searchParams: Promise.resolve({}) }))
  expect(screen.getByText('검사 통과·생략')).toBeDefined()
  expect(screen.getByText('미사용')).toBeDefined()
  expect(screen.queryByText('사용 가능')).toBeNull()
  expect(await screenNow(1)).toEqual({ ok: true, message: '검사를 통과했습니다. 사진 게시에는 검증된 변형본이 필요합니다.' })
})

it('blocks creation for disabled settings, missing Azure, and used photos without blocking existing variants', async () => {
  mocks.settings.image_variation_enabled = false
  const view = render(await MediaPage({ searchParams: Promise.resolve({}) }))
  expect((screen.getByRole('button', { name: '변형 만들기' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText('설정에서 사진 변형이 꺼져 있습니다.')).toBeDefined()
  expect(await queueVariation(1)).toMatchObject({ ok: false, message: '설정에서 사진 변형이 꺼져 있습니다.' })
  expect(mocks.enqueue).not.toHaveBeenCalled()

  mocks.settings.image_variation_enabled = true
  mocks.azure.mockReturnValue(false)
  view.rerender(await MediaPage({ searchParams: Promise.resolve({}) }))
  expect((screen.getByRole('button', { name: '변형 만들기' }) as HTMLButtonElement).disabled).toBe(true)
  expect((await queueVariation(1)).ok).toBe(false)
  expect(mocks.enqueue).not.toHaveBeenCalled()
  mocks.azure.mockReturnValue(true)
  mocks.settings.image_variation_prompt = ' '
  expect((await queueVariation(1)).ok).toBe(false)
  expect(mocks.enqueue).not.toHaveBeenCalled()
  mocks.settings.image_variation_prompt = 'synthetic prompt'
  expect((await queueVariation(1)).ok).toBe(true)
  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(1, { force: true })

  view.rerender(<AssetCard asset={{ ...asset, status: 'used' }} variationDisabledReason={null} />)
  expect((screen.getByRole('button', { name: '변형 만들기' }) as HTMLButtonElement).disabled).toBe(true)
  view.rerender(<AssetCard asset={{ ...asset, status: 'used', variationUrl: '/synthetic/final', variationThumbUrl: '/synthetic/final' }} variationDisabledReason="설정에서 사진 변형이 꺼져 있습니다." />)
  expect((screen.getByRole('button', { name: '변형 선택 해제' }) as HTMLButtonElement).disabled).toBe(false)
  expect((screen.getByRole('button', { name: 'synthetic.jpg 원본과 변형 비교' }) as HTMLButtonElement).disabled).toBe(false)
})

it('keeps variation and category resets visible for video-only and empty selected categories', async () => {
  mocks.assets.mockReturnValue([{ ...row, kind: 'video' }])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'landscape', var: 'done' }) }))
  const variations = within(screen.getByRole('navigation', { name: '변형 상태' }))
  expect(variations.getByRole('link', { name: '전체 1' }).getAttribute('href')).toBe('/media?view=scene&cat=landscape')
  expect(screen.getByRole('link', { name: '필터 해제' }).getAttribute('href')).toBe('/media?view=scene')
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'landscape' }) }))
  expect(view.container.querySelector('video')).not.toBeNull()
  expect(screen.queryByRole('button', { name: '변형 만들기' })).toBeNull()

  mocks.assets.mockReturnValue([])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'landscape', var: 'done' }) }))
  expect(screen.getByRole('link', { name: '풍경 0' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('navigation', { name: '변형 상태' })).toBeDefined()
  expect(screen.getByRole('link', { name: '필터 해제' }).getAttribute('href')).toBe('/media?view=scene')
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'none' }) }))
  expect(screen.getByRole('link', { name: '카테고리 없음 0' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('link', { name: '필터 해제' })).toBeDefined()
})

it('shows empty categories muted by default and hides them only when asked', async () => {
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  const cats = () => within(screen.getByRole('navigation', { name: '카테고리' }))
  expect(cats().getByRole('link', { name: '풍경 1' }).className).not.toContain('border-dashed')
  expect(cats().getByRole('link', { name: '동물 0' }).className).toContain('border-dashed')
  expect(cats().getByRole('link', { name: '동물 0' }).getAttribute('href')).toBe('/media?view=scene&cat=animal')
  expect(cats().getByRole('link', { name: '사진 있는 것만' }).getAttribute('href')).toBe('/media?view=scene&cats=has')

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cats: 'has', var: 'none' }) }))
  expect(cats().queryByRole('link', { name: '동물 0' })).toBeNull()
  expect(cats().getByRole('link', { name: '풍경 1' }).getAttribute('href')).toBe('/media?view=scene&cat=landscape&var=none&cats=has')
  expect(cats().getByRole('link', { name: '전체 보기' }).getAttribute('href')).toBe('/media?view=scene&var=none')

  mocks.assets.mockReturnValue([])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  expect(cats().getByRole('link', { name: '동물 0' })).toBeDefined()
})

it('lets a missing asset use the existing recheck action after restoring the original file', async () => {
  render(<AssetCard asset={{ ...asset, status: 'missing', previewUrl: null }} variationDisabledReason={null} />)
  const button = screen.getByRole('button', { name: '다시 검사' })
  expect(button.getAttribute('title')).toBe('파일을 원래 위치에 복원한 뒤 다시 검사하세요.')
  await act(async () => { fireEvent.click(button) })
  expect(mocks.recheck).toHaveBeenCalledExactlyOnceWith(1)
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
