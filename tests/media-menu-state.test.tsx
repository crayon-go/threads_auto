// @vitest-environment jsdom

import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import MediaPage from '../src/app/media/page'
import { AssetCard, type AssetView } from '../src/app/media/asset-card'
import { queueVariation } from '../src/app/media/actions'
import { JobPanel } from '../src/app/studio/job-panel'
import type { JobSnapshot } from '../src/lib/services/studio-snapshot'
import type { MediaAssetRow } from '../src/lib/services/media-manager'

const mocks = vi.hoisted(() => ({
  settings: { image_variation_enabled: true, image_variation_prompt: 'synthetic prompt', media_screen_enabled: true },
  azure: vi.fn(() => true),
  assets: vi.fn<() => Partial<MediaAssetRow>[]>(() => []),
  enqueue: vi.fn(() => ({ ok: true, started: false, running: 0, queued: 1 })),
  recheck: vi.fn(async () => ({ ok: true, message: '파일 규격을 다시 검사했습니다.' })),
  pollJob: vi.fn(), sendSelectedToInbox: vi.fn(), retryGeneration: vi.fn(),
  refine: vi.fn(async () => ({ ok: true, message: '추가 변형을 시작했습니다.' })),
  select: vi.fn(async () => ({ ok: true, message: '이 결과를 변형본으로 등록했습니다.' })),
  aside: vi.fn(async () => ({ ok: true, message: '보관했습니다. 글에는 쓰이지 않습니다.' })),
  priority: vi.fn(async () => ({ ok: true, message: '우선 사진으로 표시했습니다.' })),
  bulkDelete: vi.fn(), notify: vi.fn(), remove: vi.fn(), purge: vi.fn(),
  preview: vi.fn(() => '/synthetic/preview'),
  prepare: vi.fn(() => ({ get: () => ({ n: 0 }), all: (): unknown[] => [] })),
}))
vi.mock('../src/app/media/actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/app/media/actions')>(),
  refineVariation: mocks.refine, selectVariant: mocks.select, setAsideAction: mocks.aside, setPriorityAction: mocks.priority, deleteAssetsAction: mocks.bulkDelete, deleteAsset: mocks.remove, purgeBlockedAction: mocks.purge,
}))
vi.mock('@/components/action-notice', () => ({ ACTION_NETWORK_ERROR: 'network', useActionNotice: () => ({ notify: mocks.notify }) }))
vi.mock('@/lib/db', () => ({ getDb: () => ({ prepare: mocks.prepare }) }))
vi.mock('@/lib/settings', () => ({ getSettings: () => mocks.settings }))
// 머리의 '사진 자동 검사' 스위치는 라우터가 있어야 그려진다 — 이 테스트는 사진 목록만 본다
vi.mock('../src/app/media/screen-auto', () => ({ ScreenAuto: () => null }))
vi.mock('../src/app/media/variation-auto', () => ({ VariationAuto: () => null }))
vi.mock('@/lib/scheduler/variation-schedule', () => ({ nextVariationRun: () => null }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn() }))
vi.mock('@/lib/services/media-bindings', () => ({ invalidateMediaPost: vi.fn(), bindActiveVariantToPendingPosts: vi.fn() }))
vi.mock('@/lib/clients/azure-image', () => ({
  isAzureImageConfigured: mocks.azure, imageEnvNames: () => ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT'],
}))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => true }))
vi.mock('@/lib/clients/media-host', () => ({ mediaPreviewUrl: mocks.preview }))
vi.mock('@/lib/media/categories', () => import('../src/lib/media/categories'))
vi.mock('@/lib/media/spec', () => import('../src/lib/media/spec'))
vi.mock('@/lib/media/refine', () => import('../src/lib/media/refine'))
vi.mock('@/lib/media/screen-reason', () => import('../src/lib/media/screen-reason'))
vi.mock('@/lib/media/file-hash', () => ({ fileDigest: vi.fn() }))
vi.mock('@/lib/media/paths', () => ({ GENERATED_DIR: '/synthetic/generated' }))
vi.mock('@/lib/services/media-manager', () => ({
  listAssets: mocks.assets, countAssets: () => ({ inbox: 1, reserved: 0, used: 2, missing: 0, rejected: 0 }), MAX_VARIATION_ATTEMPTS: 3, assetLifecycleError: () => null, recheck: mocks.recheck,
}))
vi.mock('@/lib/services/media-screener', () => ({
  countUncategorized: () => 0, isBulkCategorizeRunning: () => false, isBulkScreenRunning: () => false,
  bulkScreenProgress: () => ({ stopped: null }),
  screenFlagLabels: () => [],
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
vi.mock('../src/components/use-studio-status', () => ({ useStudioJobStatus: () => mocks.pollJob }))

const asset: AssetView = {
  id: 1, filename: 'synthetic.jpg', kind: 'image', status: 'inbox', size: '1 KB', when: '방금',
  screen: 'passed', screenReason: null, screenFlags: [], aiLook: null, subject: 'scene', category: 'sky', categoryLabel: '하늘·노을',
  note: null, previewUrl: '/synthetic/source', fullUrl: '/synthetic/source', variationUrl: null,
  variationThumbUrl: null, activeVariantId: null, variants: [], variationError: null, variationGaveUp: false, usedByPostId: null,
}
const row: Partial<MediaAssetRow> = {
  id: 1, filename: asset.filename, kind: 'image', status: 'inbox', path: '/synthetic/source',
  bytes: 1024, screen_state: 'passed', subject: 'scene', category: 'sky', note: null,
  variation_attempts: 0, created_at: '2026-01-15T12:00:00Z', used_at: null,
}

beforeEach(() => {
  mocks.settings.image_variation_enabled = true
  mocks.settings.image_variation_prompt = 'synthetic prompt'
  mocks.azure.mockReturnValue(true)
  mocks.assets.mockReturnValue([row])
  mocks.prepare.mockImplementation(() => ({ get: () => ({ n: 0 }), all: () => [] }))
})
afterEach(cleanup)

it('signs previews and reads variation history only for the current page, preserving full-library filters', async () => {
  const rows = Array.from({ length: 121 }, (_, i) => ({ ...row, id: 121 - i, path: `/synthetic/${121 - i}.jpg` }))
  mocks.assets.mockReturnValue(rows)
  const variants = rows.map((a) => ({ id: a.id, asset_id: a.id, path: `/synthetic/v${a.id}.jpg`, sha256: 'a'.repeat(64) }))
  const historyIds: number[][] = []
  mocks.prepare.mockImplementation((...args: unknown[]) => ({
    get: () => ({ n: 0 }),
    all: (...ids: number[]) => {
      if (String(args[0]).includes('a.id IN')) {
        historyIds.push(ids)
        return variants.filter((v) => ids.includes(v.asset_id))
      }
      return variants
    },
  }))
  render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', var: 'done', page: '2' }) }))
  expect(historyIds).toEqual([Array.from({ length: 60 }, (_, i) => 61 - i)])
  // 4 source/active URLs + 3 history URLs per displayed photo, regardless of total inventory.
  expect(mocks.preview).toHaveBeenCalledTimes(60 * 7)
  expect(screen.getByRole('link', { name: '변형 완료 121' })).toBeDefined()
  expect(screen.getByText('61–120 / 121장')).toBeDefined()
  expect(screen.queryByText('#121')).toBeNull()
  expect(screen.getByText('#61')).toBeDefined()
})

it('labels screening separately from publication readiness for a photo without a variant', async () => {
  render(await MediaPage({ searchParams: Promise.resolve({}) }))
  expect(mocks.assets).toHaveBeenCalledWith(['inbox', 'reserved', 'missing', 'rejected'])
  expect(screen.getByText('게시에 사용').parentElement?.textContent).toContain('2')
  expect(screen.getByText('게시물 → 사용한 이미지')).toBeDefined()
  expect(screen.getByText('검사 통과·생략')).toBeDefined()
  expect(screen.getByText('미사용')).toBeDefined()
  expect(screen.queryByText('사용 가능')).toBeNull()
  expect(screen.queryByRole('button', { name: '지금 검사' })).toBeNull()
  expect(screen.getByText('#1')).toBeDefined()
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
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'sky', var: 'done' }) }))
  const variations = within(screen.getByRole('navigation', { name: '변형 상태' }))
  expect(variations.getByRole('link', { name: '전체 1' }).getAttribute('href')).toBe('/media?view=scene&cat=sky')
  expect(screen.getByRole('link', { name: '필터 해제' }).getAttribute('href')).toBe('/media?view=scene')
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'sky' }) }))
  expect(view.container.querySelector('video')).not.toBeNull()
  expect(screen.queryByRole('button', { name: '변형 만들기' })).toBeNull()

  mocks.assets.mockReturnValue([])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'sky', var: 'done' }) }))
  expect(screen.getByRole('link', { name: '하늘·노을 0' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('navigation', { name: '변형 상태' })).toBeDefined()
  expect(screen.getByRole('link', { name: '필터 해제' }).getAttribute('href')).toBe('/media?view=scene')
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'none' }) }))
  expect(screen.getByRole('link', { name: '카테고리 없음 0' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('link', { name: '필터 해제' })).toBeDefined()
})

it('shows empty categories muted by default and hides them only when asked', async () => {
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  const cats = () => within(screen.getByRole('navigation', { name: '카테고리' }))
  expect(cats().getByRole('link', { name: '하늘·노을 1' }).className).toContain('text-foreground')
  expect(cats().getByRole('link', { name: '동물 0' }).className).toContain('border-transparent')
  expect(cats().getByRole('link', { name: '동물 0' }).getAttribute('href')).toBe('/media?view=scene&cat=animal')
  expect(cats().getByRole('link', { name: '사진 있는 것만' }).getAttribute('href')).toBe('/media?view=scene&cats=has')

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cats: 'has', var: 'none' }) }))
  expect(cats().queryByRole('link', { name: '동물 0' })).toBeNull()
  expect(cats().getByRole('link', { name: '하늘·노을 1' }).getAttribute('href')).toBe('/media?view=scene&cat=sky&var=none&cats=has')
  expect(cats().getByRole('link', { name: '전체 보기' }).getAttribute('href')).toBe('/media?view=scene&var=none')

  mocks.assets.mockReturnValue([])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  expect(cats().getByRole('link', { name: '동물 0' })).toBeDefined()
})

it('gives the person view its own two-level categories and ignores scene keys left by screening', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', category: 'crew_cabin', region: 'americas' },
    { ...row, id: 2, subject: 'person', filename: 'b.jpg', category: 'fashion' },
    { ...row, id: 3, subject: 'person', filename: 'c.jpg', category: 'crew_group' },
  ])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'person' }) }))
  const cats = () => within(screen.getByRole('navigation', { name: '카테고리' }))
  expect(cats().getByRole('link', { name: '근무 중 2' }).getAttribute('href')).toBe('/media?view=person&cat=work')
  // 인물 사진에 붙은 풍경용 키는 인물 카테고리로 치지 않는다 (다시 분류 대상)
  expect(cats().getByRole('link', { name: '카테고리 없음 1' })).toBeDefined()
  expect(cats().queryByRole('link', { name: /패션/ })).toBeNull()
  // 인물 메뉴에는 지역이 없다 (2026-11-18 사용자)
  expect(screen.getByText('기내 근무')).toBeDefined()
  expect(screen.queryByText('기내 근무 · 미주')).toBeNull()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', cat: 'work' }) }))
  const sub = within(screen.getByRole('navigation', { name: '세부 카테고리' }))
  expect(sub.getByRole('link', { name: '동료와 함께 1' }).getAttribute('href')).toBe('/media?view=person&cat=crew_group')
  expect(view.container.querySelectorAll('[data-asset-id]')).toHaveLength(2)
  expect(screen.queryByRole('navigation', { name: '지역' })).toBeNull()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', cat: 'fashion' }) }))
  expect(cats().getByRole('link', { name: '전체 3' }).getAttribute('aria-current')).toBe('page')
})

it('lets the person view filter by how many people are in the photo (2026-11-18)', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', category: 'crew_cabin', people: 'one' },
    { ...row, id: 2, subject: 'person', filename: 'b.jpg', category: 'crew_group', people: 'multi' },
    { ...row, id: 3, subject: 'person', filename: 'c.jpg', category: 'crew_cabin', people: null },
  ])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'person' }) }))
  const nav = () => within(screen.getByRole('navigation', { name: '인원' }))
  expect(nav().getByRole('link', { name: '1명 1' }).getAttribute('href')).toBe('/media?view=person&people=one')
  expect(nav().getByRole('link', { name: '2명 이상 1' })).toBeDefined()
  expect(nav().getByRole('link', { name: '아직 안 매김 1' })).toBeDefined()
  expect(screen.getByText('기내 근무 · 1명')).toBeDefined()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', people: 'multi' }) }))
  expect(view.container.querySelectorAll('[data-asset-id]')).toHaveLength(1)
  // 명찰 말고 글자가 보이는지도 같은 방식으로 거른다
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', category: 'crew_cabin', people: 'one', has_text: 'overlay' },
    { ...row, id: 3, subject: 'person', filename: 'c.jpg', category: 'crew_cabin', people: 'one', has_text: 'scene' },
    { ...row, id: 2, subject: 'person', filename: 'b.jpg', category: 'crew_cabin', people: 'one', has_text: 'no' },
  ])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person' }) }))
  const text = within(screen.getByRole('navigation', { name: '글자' }))
  expect(text.getByRole('link', { name: '넣은 글자 1' }).getAttribute('href')).toBe('/media?view=person&text=overlay')
  expect(text.getByRole('link', { name: '사진 속 글자 1' })).toBeDefined()
  expect(text.getByRole('link', { name: '글자 없음 1' })).toBeDefined()
  expect(screen.getByText('기내 근무 · 1명 · 넣은 글자')).toBeDefined()
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', text: 'no' }) }))
  expect([...view.container.querySelectorAll('[data-asset-id]')].map((e) => e.getAttribute('data-asset-id'))).toEqual(['2'])
  // 인원은 인물 없는 사진에는 없다
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  expect(screen.queryByRole('navigation', { name: '인원' })).toBeNull()
})

it('splits the quarantine view by reason, keeping AI text garbling apart from other AI traces (2026-11-18)', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', screen_state: 'blocked', screen_flags: '["name"]', screen_reason: '명찰에 다른 이름' },
    { ...row, id: 2, subject: 'person', filename: 'b.jpg', screen_state: 'blocked', screen_flags: '["uniform"]', screen_reason: '아시아나 승무복' },
    { ...row, id: 3, subject: 'person', filename: 'c.jpg', screen_state: 'blocked', screen_flags: '["ai_look"]', screen_reason: 'AI 티(글자) — 다시 만들어도…' },
    { ...row, id: 4, subject: 'person', filename: 'd.jpg', screen_state: 'blocked', screen_flags: '["ai_look"]', screen_reason: 'AI 티 — 원본에서 다시 만들어도 남아…' },
    { ...row, id: 5, subject: 'person', filename: 'e.jpg', screen_state: 'passed', screen_flags: null },
  ])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked' }) }))
  const nav = () => within(screen.getByRole('navigation', { name: '격리 사유' }))
  expect(nav().getByRole('link', { name: '전체 4' })).toBeDefined()
  expect(nav().getByRole('link', { name: '본인이 아닌 이름 1' }).getAttribute('href')).toBe('/media?view=blocked&why=name')
  expect(nav().getByRole('link', { name: '다른 항공사 승무복 1' })).toBeDefined()
  expect(nav().getByRole('link', { name: 'AI 티 — 글자 1' })).toBeDefined()
  expect(nav().getByRole('link', { name: 'AI 티 — 그 밖 1' })).toBeDefined()
  expect(nav().queryByRole('link', { name: /파일을 못 읽음/ })).toBeNull()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked', why: 'ai_text' }) }))
  expect([...view.container.querySelectorAll('[data-asset-id]')].map((e) => e.getAttribute('data-asset-id'))).toEqual(['3'])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person' }) }))
  expect(screen.queryByRole('navigation', { name: '격리 사유' })).toBeNull()
})

it('tells quarantined person photos apart from scene photos (2026-11-20)', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', screen_state: 'blocked', screen_flags: '["name"]', screen_reason: '명찰에 다른 이름' },
    { ...row, id: 2, subject: 'person', filename: 'b.jpg', screen_state: 'blocked', screen_flags: '["ai_look"]', screen_reason: 'AI 티(글자) — 다시 만들어도…' },
    { ...row, id: 3, subject: 'scene', filename: 'c.jpg', screen_state: 'blocked', screen_flags: '["ai_look"]', screen_reason: 'AI 티(글자) — 다시 만들어도…' },
    { ...row, id: 4, subject: 'scene', filename: 'd.jpg', screen_state: 'passed', screen_flags: null },
  ])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked' }) }))
  const nav = () => within(screen.getByRole('navigation', { name: '격리 구분' }))
  expect(nav().getByRole('link', { name: '전체 3' })).toBeDefined()
  expect(nav().getByRole('link', { name: '인물 2' }).getAttribute('href')).toBe('/media?view=blocked&from=person')
  expect(nav().getByRole('link', { name: '인물 없음 1' })).toBeDefined()
  expect(nav().queryByRole('link', { name: /미분류/ })).toBeNull()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked', from: 'scene', why: 'ai_text' }) }))
  expect([...view.container.querySelectorAll('[data-asset-id]')].map((e) => e.getAttribute('data-asset-id'))).toEqual(['3'])
  expect(within(screen.getByRole('navigation', { name: '격리 사유' })).getByRole('link', { name: 'AI 티 — 글자 1' }).getAttribute('href'))
    .toBe('/media?view=blocked&why=ai_text&from=scene')
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', from: 'scene' }) }))
  expect(screen.queryByRole('navigation', { name: '격리 구분' })).toBeNull()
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

it('shows the quarantine reason under the zoomed photo and the comparison (2026-11-20)', () => {
  const blocked = { ...asset, screen: 'blocked' as const, screenReason: '명찰에 다른 이름', screenFlags: ['name'] }
  const view = render(<AssetCard asset={blocked} variationDisabledReason={null} />)
  fireEvent.click(screen.getByRole('button', { name: 'synthetic.jpg 크게 보기' }))
  expect(within(screen.getByRole('dialog', { name: 'synthetic.jpg 크게 보기' })).getByText('격리: 명찰에 다른 이름 (name)')).toBeDefined()
  fireEvent.click(screen.getByRole('dialog'))
  const variants = [{ id: 11, thumbUrl: '/synthetic/v11', url: '/synthetic/v11', parentId: null, guide: null, when: '어제', downloadUrl: null, downloadName: '' }]
  view.rerender(<AssetCard asset={{ ...blocked, variationUrl: '/synthetic/v11', variationThumbUrl: '/synthetic/v11', activeVariantId: 11, variants }} variationDisabledReason={null} />)
  fireEvent.click(screen.getByRole('button', { name: 'synthetic.jpg 원본과 변형 비교' }))
  expect(within(screen.getByRole('dialog', { name: 'synthetic.jpg 원본과 변형 비교' })).getByText('격리: 명찰에 다른 이름 (name)')).toBeDefined()
  view.unmount()
  render(<AssetCard asset={asset} variationDisabledReason={null} />)
  fireEvent.click(screen.getByRole('button', { name: 'synthetic.jpg 크게 보기' }))
  expect(within(screen.getByRole('dialog')).queryByText(/격리:/)).toBeNull()
})

it('compares the original with the registered variant, registers a strip result, and sends a guided refinement', async () => {
  const variants = [
    { id: 11, thumbUrl: '/synthetic/v11', url: '/synthetic/v11', parentId: null, guide: null, when: '어제', downloadUrl: '/synthetic/full11', downloadName: '사진1-결과1.png' },
    { id: 12, thumbUrl: '/synthetic/v12', url: '/synthetic/v12', parentId: 11, guide: '액자를 풍경화로', when: '방금', downloadUrl: '/synthetic/full12', downloadName: '사진1-결과2.png' },
  ]
  render(<AssetCard asset={{ ...asset, variationUrl: '/synthetic/v12', variationThumbUrl: '/synthetic/v12', activeVariantId: 12, variants }} variationDisabledReason={null} />)
  fireEvent.click(screen.getByRole('button', { name: 'synthetic.jpg 원본과 변형 비교' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText(/결과 2\/2/)).toBeDefined()
  expect(within(dialog).getByText('결과 1에 수정 요청: 액자를 풍경화로')).toBeDefined()
  expect(within(dialog).getByRole('button', { name: '결과 2 (등록됨)' }).getAttribute('aria-pressed')).toBe('true')
  const download = within(dialog).getByRole('link', { name: '결과 2 다운로드' })
  expect(download.getAttribute('href')).toBe('/synthetic/full12')
  expect(download.getAttribute('download')).toBe('사진1-결과2.png')
  const refine = within(dialog).getByRole('button', { name: '추가 변형' }) as HTMLButtonElement
  expect(refine.disabled).toBe(true)

  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '결과 1' })) })
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith(1, 11)
  // 등록 응답 뒤 새 props 가 오기 전에도 고른 결과를 유지한다 (1→2→1 깜빡임 방지)
  expect(within(dialog).getByAltText('synthetic.jpg 변형').getAttribute('src')).toBe('/synthetic/v11')
  expect(within(dialog).getByRole('link', { name: '결과 1 다운로드' }).getAttribute('href')).toBe('/synthetic/full11')

  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '스카프는 그대로' } })
  expect(refine.disabled).toBe(false)
  await act(async () => { fireEvent.click(refine) })
  expect(mocks.refine).toHaveBeenCalledExactlyOnceWith(1, 12, '스카프는 그대로')
  expect((within(dialog).getByRole('textbox') as HTMLTextAreaElement).value).toBe('')
})

it('keeps a picked result through the refresh and reverts it when registration fails', async () => {
  const variants = [
    { id: 11, thumbUrl: '/synthetic/v11', url: '/synthetic/v11', parentId: null, guide: null, when: '어제', downloadUrl: '/synthetic/full11', downloadName: '사진1-결과1.png' },
    { id: 12, thumbUrl: '/synthetic/v12', url: '/synthetic/v12', parentId: null, guide: null, when: '방금', downloadUrl: '/synthetic/full12', downloadName: '사진1-결과2.png' },
  ]
  const card = (active: number) => <AssetCard asset={{ ...asset, variationUrl: `/synthetic/v${active}`, variationThumbUrl: `/synthetic/v${active}`, activeVariantId: active, variants }} variationDisabledReason={null} />
  const view = render(card(12))
  fireEvent.click(screen.getByRole('button', { name: 'synthetic.jpg 원본과 변형 비교' }))
  const shown = () => within(screen.getByRole('dialog')).getByAltText('synthetic.jpg 변형').getAttribute('src')

  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '결과 1' })) })
  view.rerender(card(11))
  expect(shown()).toBe('/synthetic/v11')

  mocks.select.mockResolvedValueOnce({ ok: false, message: '사진 정보가 변경됐습니다.' })
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '결과 2' })) })
  expect(shown()).toBe('/synthetic/v11')
  expect(within(screen.getByRole('dialog')).getByText('사진 정보가 변경됐습니다.')).toBeDefined()
})

it('hides the card at once on set-aside or delete, shows nothing on success, and brings it back with the reason on failure', async () => {
  const view = render(<AssetCard asset={asset} variationDisabledReason={null} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '보관' })) })
  expect(mocks.aside).toHaveBeenCalledExactlyOnceWith(1)
  expect(view.container.querySelector('[data-asset-id]')).toBeNull()
  expect(screen.queryByText('보관했습니다. 글에는 쓰이지 않습니다.')).toBeNull()
  cleanup()

  let finish: (r: unknown) => void = () => {}
  mocks.remove.mockReset().mockImplementation(() => new Promise((r) => { finish = r }))
  const again = render(<AssetCard asset={asset} variationDisabledReason={null} />)
  fireEvent.click(screen.getByRole('button', { name: '삭제' }))
  expect(again.container.querySelector('[data-asset-id]')).toBeNull()
  await act(async () => finish({ ok: false, message: '변형 작업을 확인한 뒤 다시 삭제하세요.' }))
  expect(again.container.querySelector('[data-asset-id="1"]')).not.toBeNull()
  expect(screen.getByText('변형 작업을 확인한 뒤 다시 삭제하세요.')).toBeDefined()
  cleanup()

  render(<AssetCard asset={{ ...asset, status: 'reserved', usedByPostId: 9 }} variationDisabledReason={null} />)
  expect(screen.queryByRole('button', { name: '보관' })).toBeNull()
})

it('deletes only the photos shown in the selected category, hiding them at once and keeping reserved ones', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1 }, { ...row, id: 2, filename: 'b.jpg' }, { ...row, id: 3, filename: 'c.jpg', status: 'reserved' },
    { ...row, id: 4, filename: 'd.jpg', category: 'food' },
  ])
  let finish: (r: unknown) => void = () => {}
  mocks.bulkDelete.mockReset().mockImplementation(() => new Promise((r) => { finish = r }))
  mocks.notify.mockReset()
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'sky' }) }))
  fireEvent.click(screen.getByRole('button', { name: '하늘·노을 전체 삭제 (2개)' }))
  expect(screen.getByText('하늘·노을 2개를 삭제함으로 옮길까요? 게시 예정 1개는 남깁니다.')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: '2개 삭제' }))
  expect(mocks.bulkDelete).toHaveBeenCalledExactlyOnceWith([1, 2])
  const card = (id: number) => view.container.querySelector<HTMLElement>(`[data-asset-id="${id}"]`)!
  expect([card(1).hidden, card(2).hidden, card(3).hidden]).toEqual([true, true, false])
  await act(async () => finish({ ok: false, message: '1개를 삭제했습니다. 1개는 지우지 못했습니다', kept: [2] }))
  expect([card(1).hidden, card(2).hidden]).toEqual([true, false])
  expect(mocks.notify).toHaveBeenCalledOnce()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  expect(screen.queryByRole('button', { name: /전체 삭제/ })).toBeNull()
})

it('shows the library 60 photos a page, keeping counts for all of them and starting filters again from page 1', async () => {
  mocks.assets.mockReturnValue(Array.from({ length: 130 }, (_, i) => ({ ...row, id: 1000 - i, filename: `p${i}.jpg`, category: i % 2 ? 'cafe' : 'sky' })))
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', page: '2' }) }))
  const ids = [...view.container.querySelectorAll('[data-asset-id]')].map((el) => Number((el as HTMLElement).dataset.assetId))
  expect(ids).toHaveLength(60)
  expect(ids[0]).toBe(940)
  expect(screen.getByText('61–120 / 130장')).toBeDefined()
  const pager = within(screen.getByRole('navigation', { name: '쪽' }))
  expect(pager.getByRole('link', { name: '2' }).getAttribute('aria-current')).toBe('page')
  expect(pager.getByRole('link', { name: '다음' }).getAttribute('href')).toBe('/media?view=scene&page=3#library')
  expect(pager.getByRole('link', { name: '이전' }).getAttribute('href')).toBe('/media?view=scene#library')
  // 개수와 필터 링크는 전체를 기준으로 하고, 필터를 바꾸면 첫 쪽부터 본다
  const cats = within(screen.getByRole('navigation', { name: '카테고리' }))
  expect(cats.getByRole('link', { name: '카페 65' }).getAttribute('href')).toBe('/media?view=scene&cat=cafe')
  expect(cats.getByRole('link', { name: '하늘·노을 65' })).toBeDefined()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', page: '99' }) }))
  expect(view.container.querySelectorAll('[data-asset-id]')).toHaveLength(10)
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'cafe' }) }))
  expect(within(screen.getByRole('navigation', { name: '쪽' })).getByRole('link', { name: '1' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('button', { name: '카페 전체 삭제 (65개)' })).toBeDefined()
})

it('deletes quarantined photos for good, one at a time or all at once, after saying it cannot be undone', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, screen_state: 'blocked' }, { ...row, id: 2, filename: 'b.jpg', screen_state: 'blocked' },
    { ...row, id: 3, filename: 'c.jpg' },
  ])
  mocks.purge.mockReset().mockResolvedValue({ ok: true, message: 'done', kept: [] })
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked' }) }))
  expect(view.container.querySelectorAll('[data-asset-id]')).toHaveLength(2)
  expect(screen.getAllByRole('button', { name: '완전 삭제' })).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: '격리 전체 삭제 (2개)' }))
  expect(screen.getByText('격리 2개를 원본까지 완전히 지울까요? 되돌릴 수 없습니다.')).toBeDefined()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '2개 완전 삭제' })) })
  expect(mocks.purge).toHaveBeenCalledExactlyOnceWith([1, 2])
  expect(mocks.bulkDelete).not.toHaveBeenCalled()
})

it('deletes only the quarantined photos on the page being viewed', async () => {
  mocks.assets.mockReturnValue(Array.from({ length: 65 }, (_, i) => ({ ...row, id: i + 1, filename: `q${i}.jpg`, screen_state: 'blocked' })))
  mocks.purge.mockReset().mockResolvedValue({ ok: true, message: 'done', kept: [] })
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked', page: '2' }) }))
  const onPage = [...view.container.querySelectorAll('[data-asset-id]')].map((el) => Number(el.getAttribute('data-asset-id')))
  expect(onPage).toHaveLength(5)
  expect(screen.getByRole('button', { name: '격리 전체 삭제 (65개)' })).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: '현재 페이지 삭제 (5개)' }))
  expect(screen.getByText('현재 페이지(2쪽) 5개를 원본까지 완전히 지울까요? 되돌릴 수 없습니다.')).toBeDefined()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '5개 완전 삭제' })) })
  expect(mocks.purge).toHaveBeenCalledExactlyOnceWith(onPage)
})

it('deletes only the current page of a category, next to deleting the whole category (2026-11-24)', async () => {
  mocks.assets.mockReturnValue(Array.from({ length: 161 }, (_, i) => ({ ...row, id: 1000 - i, filename: `s${i}.jpg`,
    status: i === 0 ? 'reserved' as const : 'inbox' as const })))
  mocks.bulkDelete.mockReset().mockResolvedValue({ ok: true, message: 'done', kept: [] })
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'sky' }) }))
  const onPage = [...view.container.querySelectorAll('[data-asset-id]')].map((el) => Number(el.getAttribute('data-asset-id')))
  expect(onPage).toHaveLength(60)
  const all = screen.getByRole('button', { name: '하늘·노을 전체 삭제 (160개)' })
  const pageButton = screen.getByRole('button', { name: '현재 페이지 삭제 (59개)' })
  // 현재 페이지 삭제가 전체 삭제 왼쪽에 있다
  expect(pageButton.compareDocumentPosition(all) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(pageButton)
  expect(screen.getByText('현재 페이지(1쪽) 59개를 삭제함으로 옮길까요? 게시 예정 1개는 남깁니다.')).toBeDefined()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '59개 삭제' })) })
  expect(mocks.bulkDelete).toHaveBeenCalledExactlyOnceWith(onPage.filter((id) => id !== 1000))

  // 한 페이지뿐이면 전체 삭제와 같으니 현재 페이지 버튼은 없다
  mocks.assets.mockReturnValue([{ ...row, id: 1 }, { ...row, id: 2, filename: 'b.jpg' }])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'sky' }) }))
  expect(screen.queryByRole('button', { name: /현재 페이지 삭제/ })).toBeNull()
  expect(screen.getByRole('button', { name: '하늘·노을 전체 삭제 (2개)' })).toBeDefined()
})

it('groups scene categories in two levels and filters by where the photo was taken', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, category: 'food_korean', region: 'kr' },
    { ...row, id: 2, filename: 'b.jpg', category: 'food', region: null },
    { ...row, id: 3, filename: 'c.jpg', category: 'food_japanese', region: 'japan' },
    { ...row, id: 4, filename: 'd.jpg', category: 'dog', region: 'unknown' },
  ])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  const cats = () => within(screen.getByRole('navigation', { name: '카테고리' }))
  // 상위 칩은 하위와 나누기 전 키를 모두 센다
  expect(cats().getByRole('link', { name: '식사 3' }).getAttribute('href')).toBe('/media?view=scene&cat=food')
  expect(cats().getByRole('link', { name: '동물 1' })).toBeDefined()
  expect(screen.queryByRole('navigation', { name: '세부 카테고리' })).toBeNull()

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'food' }) }))
  const sub = within(screen.getByRole('navigation', { name: '세부 카테고리' }))
  expect(sub.getByRole('link', { name: '식사 전체 3' }).getAttribute('aria-current')).toBe('page')
  expect(sub.getByRole('link', { name: '일식·해산물 1' }).getAttribute('href')).toBe('/media?view=scene&cat=food_japanese')
  expect(sub.getByText('나누기 전 1장')).toBeDefined()
  expect(view.container.querySelectorAll('[data-asset-id]')).toHaveLength(3)

  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'food_korean' }) }))
  expect([...view.container.querySelectorAll('[data-asset-id]')].map((el) => el.getAttribute('data-asset-id'))).toEqual(['1'])
  expect(cats().getByRole('link', { name: '식사 3' }).getAttribute('aria-current')).toBe('page')

  // 지역은 카테고리와 따로 고른다
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', region: 'japan' }) }))
  const regions = within(screen.getByRole('navigation', { name: '지역' }))
  expect(regions.getByRole('link', { name: '일본 1' }).getAttribute('aria-current')).toBe('page')
  expect(regions.getByRole('link', { name: '아직 안 매김 1' })).toBeDefined()
  expect([...view.container.querySelectorAll('[data-asset-id]')].map((el) => el.getAttribute('data-asset-id'))).toEqual(['3'])
  // 카테고리 숫자는 지역과 상관없이 세고, 카테고리를 바꾸면 지역은 풀린다
  expect(cats().getByRole('link', { name: '식사 3' }).getAttribute('href')).toBe('/media?view=scene&cat=food')
  expect(screen.getByText('일식·해산물 · 일본')).toBeDefined()
})

it('names the region in the bulk delete button and deletes only what the category and region filters show', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, category: 'travel_abroad', region: 'japan' },
    { ...row, id: 2, filename: 'b.jpg', category: 'travel_abroad', region: 'europe' },
    { ...row, id: 3, filename: 'c.jpg', category: 'cafe', region: 'japan' },
  ])
  mocks.bulkDelete.mockReset().mockResolvedValue({ ok: true, message: 'done', kept: [] })
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'travel_abroad', region: 'japan' }) }))
  expect(screen.queryByRole('button', { name: /^해외여행 전체 삭제/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '해외여행 · 일본 전체 삭제 (1개)' }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '1개 삭제' })) })
  expect(mocks.bulkDelete).toHaveBeenCalledExactlyOnceWith([1])
  // 지역을 골라도 카테고리 숫자는 그대로다
  expect(within(screen.getByRole('navigation', { name: '카테고리' })).getByRole('link', { name: '카페 1' })).toBeDefined()

  // 지역만 골라도 그 지역 전체를 지울 수 있다
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', region: 'japan' }) }))
  expect(screen.getByRole('button', { name: '일본 전체 삭제 (2개)' })).toBeDefined()
})

it('counts regions inside the chosen category so a region with no photos there is not offered', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, category: 'travel_abroad', region: 'europe' },
    { ...row, id: 2, filename: 'b.jpg', category: 'travel_abroad', region: 'europe' },
    { ...row, id: 3, filename: 'c.jpg', category: 'night', region: 'asia_etc' },
  ])
  render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'travel_abroad' }) }))
  const regions = within(screen.getByRole('navigation', { name: '지역' }))
  expect(regions.getByRole('link', { name: '전체 2' })).toBeDefined()
  expect(regions.getByRole('link', { name: '유럽 2' }).getAttribute('href')).toBe('/media?view=scene&cat=travel_abroad&region=europe')
  // 해외여행에는 없는 '그 외 아시아' 는 보이지 않는다 (전에는 전체에서 세 '1' 로 보였고 누르면 빈 화면이었다)
  expect(regions.queryByRole('link', { name: /그 외 아시아/ })).toBeNull()
})

it('splits the trash into person / scene / unclassified and keeps the split while paging (2026-11-22)', async () => {
  // 삭제함은 SQL 로 거르므로 실제 SQLite 에 돌린다
  const Database = (await import('better-sqlite3')).default
  const mem = new Database(':memory:')
  mem.exec(`CREATE TABLE media_assets (id INTEGER PRIMARY KEY, filename TEXT, kind TEXT, status TEXT, path TEXT, subject TEXT,
      deleted_at TEXT, set_aside_at TEXT, active_variant_id INTEGER, source_sha256 TEXT);
    CREATE TABLE media_variants (id INTEGER PRIMARY KEY, asset_id INTEGER, path TEXT, sha256 TEXT, source_sha256 TEXT);`)
  const insert = mem.prepare("INSERT INTO media_assets VALUES (?, ?, 'image', 'inbox', ?, ?, '2026-11-21T00:00:00Z', NULL, NULL, NULL)")
  for (let id = 1; id <= 53; id++) insert.run(id, `p${id}.jpg`, `/synthetic/p${id}.jpg`, 'person')
  insert.run(100, 's.jpg', '/synthetic/s.jpg', 'scene')
  insert.run(101, 'n.jpg', '/synthetic/n.jpg', null)
  mem.prepare("INSERT INTO media_assets VALUES (200, 'live.jpg', 'image', 'inbox', '/synthetic/live.jpg', 'scene', NULL, NULL, NULL, NULL)").run()
  mocks.prepare.mockImplementation(((sql: string) => mem.prepare(sql)) as unknown as () => { get: () => { n: number }; all: () => unknown[] })
  try {
    const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'archived' }) }))
    const nav = () => within(screen.getByRole('navigation', { name: '삭제함 구분' }))
    expect(nav().getByRole('link', { name: '전체 55' })).toBeDefined()
    expect(nav().getByRole('link', { name: '인물 53' }).getAttribute('href')).toBe('/media?view=archived&from=person')
    expect(nav().getByRole('link', { name: '인물 없음 1' })).toBeDefined()
    expect(nav().getByRole('link', { name: '미분류 1' })).toBeDefined()

    view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'archived', from: 'scene' }) }))
    expect(screen.getByText('s.jpg')).toBeDefined()
    expect(screen.queryByText('n.jpg')).toBeNull()
    expect(screen.queryByText('p53.jpg')).toBeNull()

    view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'archived', from: 'person' }) }))
    expect(screen.queryByText('s.jpg')).toBeNull()
    expect(screen.getByText('p53.jpg')).toBeDefined()
    expect(screen.getByRole('link', { name: '다음 50개' }).getAttribute('href')).toBe('/media?view=archived&from=person&before=4')

    view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'archived', from: 'person', before: '4' }) }))
    expect(['p3.jpg', 'p2.jpg', 'p1.jpg'].map((name) => screen.queryByText(name) !== null)).toEqual([true, true, true])
    expect(screen.getByRole('link', { name: '처음으로' }).getAttribute('href')).toBe('/media?view=archived&from=person')
  } finally {
    mem.close()
  }
})

it('shows a short quarantine history on released photos and drops the padding from quarantine reasons (2026-11-23)', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', screen_state: 'passed', screen_reason: '사람이 직접 통과시켰습니다.', released_reason: 'AI 티(글자): 명찰 글자가 뭉개짐' },
    { ...row, id: 2, subject: 'person', filename: 'b.jpg', screen_state: 'passed', screen_reason: null },
  ])
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'person' }) }))
  const card = (id: string) => within(view.container.querySelector(`[data-asset-id="${id}"]`) as HTMLElement)
  expect(card('1').getByText('격리 이력: AI 티(글자): 명찰 글자가 뭉개짐')).toBeDefined()
  expect(card('2').queryByText(/격리 이력/)).toBeNull()

  mocks.assets.mockReturnValue([
    { ...row, id: 3, subject: 'person', filename: 'c.jpg', screen_state: 'blocked', screen_flags: '["ai_look"]',
      screen_reason: 'AI 티(글자) — 다시 만들어도 글자는 대부분 다시 뭉개져 바로 격리했습니다: 스티커 글자가 뭉개짐', released_reason: '본인이 아닌 이름' },
  ])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'blocked' }) }))
  // 다시 격리된 사진은 지금 사유만 — 부연 설명 없이
  expect(card('3').getByText(/^격리: AI 티\(글자\): 스티커 글자가 뭉개짐/)).toBeDefined()
  expect(card('3').queryByText(/다시 만들어도/)).toBeNull()
  expect(card('3').queryByText(/격리 이력/)).toBeNull()
  // 글자만 뭉개진 것은 여전히 'AI 티 — 글자' 로 나뉜다
  expect(within(screen.getByRole('navigation', { name: '격리 사유' })).getByRole('link', { name: 'AI 티 — 글자 1' })).toBeDefined()
})

it('lets the person view split photos by publication confirmation (2026-11-24)', async () => {
  mocks.assets.mockReturnValue([
    { ...row, id: 1, subject: 'person', category: null, active_variant_id: 11, confirmed_variant_id: 11 },
    { ...row, id: 2, subject: 'person', category: null, filename: 'b.jpg', active_variant_id: 12, confirmed_variant_id: null },
    { ...row, id: 3, subject: 'person', category: null, filename: 'c.jpg', active_variant_id: 13, confirmed_variant_id: 99 },
    { ...row, id: 4, subject: 'person', category: null, filename: 'd.jpg', active_variant_id: null },
  ])
  const variants = [11, 12, 13].map((id) => ({ id, asset_id: id - 10, path: `/synthetic/v${id}.jpg`, sha256: 'a'.repeat(64) }))
  mocks.prepare.mockImplementation(() => ({ get: () => ({ n: 0 }), all: () => variants }))
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'person' }) }))
  const nav = () => within(screen.getByRole('navigation', { name: '게시 확인' }))
  expect(nav().getByRole('link', { name: '전체 4' })).toBeDefined()
  expect(nav().getByRole('link', { name: '게시 확인됨 1' }).getAttribute('href')).toBe('/media?view=person&confirm=done')
  // 변형본이 바뀌어 예전 확인이 풀린 사진(#3)은 확인 전이다
  expect(nav().getByRole('link', { name: '확인 전 2' })).toBeDefined()
  expect(nav().getByRole('link', { name: '변형 전 1' })).toBeDefined()
  const ids = () => [...view.container.querySelectorAll('[data-asset-id]')].map((e) => e.getAttribute('data-asset-id'))
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', confirm: 'todo' }) }))
  expect(ids()).toEqual(['2', '3'])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'person', confirm: 'done' }) }))
  expect(ids()).toEqual(['1'])
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', confirm: 'done' }) }))
  expect(screen.queryByRole('navigation', { name: '게시 확인' })).toBeNull()
})

it('marks a photo as priority from its card and shows the mark (2026-11-25)', async () => {
  mocks.priority.mockClear()
  const view = render(<AssetCard asset={{ ...asset }} variationDisabledReason={null} />)
  expect(screen.queryByText('우선', { selector: 'span *, span' })).toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '우선' })) })
  expect(mocks.priority).toHaveBeenCalledExactlyOnceWith(1, true)

  view.rerender(<AssetCard asset={{ ...asset, priority: true }} variationDisabledReason={null} />)
  expect(screen.getByRole('button', { name: '우선 해제' }).getAttribute('aria-pressed')).toBe('true')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '우선 해제' })) })
  expect(mocks.priority).toHaveBeenLastCalledWith(1, false)

  // 격리된 사진·게시에 쓴 사진에는 버튼이 없다
  view.rerender(<AssetCard asset={{ ...asset, screen: 'blocked' }} variationDisabledReason={null} />)
  expect(screen.queryByRole('button', { name: /^우선/ })).toBeNull()
  view.rerender(<AssetCard asset={{ ...asset, status: 'used' }} variationDisabledReason={null} />)
  expect(screen.queryByRole('button', { name: /^우선/ })).toBeNull()
})

it('offers page delete without a filter and names every filter in the delete-all button (2026-11-25)', async () => {
  mocks.assets.mockReturnValue(Array.from({ length: 70 }, (_, i) => ({ ...row, id: 500 - i, filename: `n${i}.jpg`, category: i % 2 ? 'cafe' : 'sky' })))
  const view = render(await MediaPage({ searchParams: Promise.resolve({ view: 'scene' }) }))
  // 아무 필터도 없으면 현재 페이지 삭제만 — 인물 없음 전체를 한 번에 지우는 버튼은 없다
  expect(screen.getByRole('button', { name: '현재 페이지 삭제 (60개)' })).toBeDefined()
  expect(screen.queryByRole('button', { name: /전체 삭제/ })).toBeNull()

  // 변형 필터만 골라도 전체 삭제가 나오고, 이름에 그 필터가 들어간다
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', var: 'none' }) }))
  expect(screen.getByRole('button', { name: '변형 없음 전체 삭제 (70개)' })).toBeDefined()
  view.rerender(await MediaPage({ searchParams: Promise.resolve({ view: 'scene', cat: 'cafe', var: 'none' }) }))
  expect(screen.getByRole('button', { name: '카페 · 변형 없음 전체 삭제 (35개)' })).toBeDefined()
  // 한 페이지뿐이면 현재 페이지 버튼은 없다
  expect(screen.queryByRole('button', { name: /현재 페이지 삭제/ })).toBeNull()
})
