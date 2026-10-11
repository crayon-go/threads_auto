import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JobPanel, elapsedSeconds, formatDuration, isActive, selectedImageIds } from '../src/app/studio/job-panel'
import { ImageComparison, SourceTile } from '../src/app/studio/source-preview'
import { StudioForm } from '../src/app/studio/studio-form'
import { JobHistory, type JobHistoryView } from '../src/app/studio/job-history'
import type { JobSnapshot } from '../src/app/studio/actions'

// Rendering and pure selection/time checks must never invoke a server action.
const actions = vi.hoisted(() => ({
  startGeneration: vi.fn(), retryGeneration: vi.fn(), pollJob: vi.fn(),
  pollJobs: vi.fn(), sendSelectedToInbox: vi.fn(), deleteJobAction: vi.fn(),
}))
vi.mock('../src/app/studio/actions', () => actions)
vi.mock('../src/components/use-studio-status', () => ({ useStudioStatus: () => async () => [], useStudioJobStatus: () => async () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/lib/media/upload-rules', () => import('../src/lib/media/upload-rules'))

const noop = () => {}
const snapshot: JobSnapshot = {
  id: 7, status: 'done', count: 4, error: null, outputTokens: 2000,
  outDir: 'media/studio/example', model: 'configured-image-model', quality: 'high',
  prompt: '같은 장소를 다른 구도로 촬영', createdAt: '2026-01-15T11:50:00Z',
  startedAt: '2026-01-15T11:52:00Z', finishedAt: '2026-01-15T11:55:00Z',
  retryOf: null, canRetry: false,
  source: { name: 'source.png', previewUrl: '/synthetic/source-preview', fullUrl: '/synthetic/source-full' },
  images: [
    { id: 11, filename: 'long-hashed-generated-name-1.png', previewUrl: '/synthetic/preview-1', fullUrl: '/synthetic/full-1', sent: true },
    { id: 12, filename: 'long-hashed-generated-name-2.png', previewUrl: '/synthetic/preview-2', fullUrl: '/synthetic/full-2', sent: false },
  ],
  download: { expires: 1234, token: 'synthetic-token' },
}

function panel(overrides: Partial<JobSnapshot> = {}) {
  return renderToStaticMarkup(<JobPanel jobId={7} initialSnapshot={{ ...snapshot, ...overrides }} onSnapshots={noop} onCreated={noop} />)
}

afterEach(() => {
  for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled()
})

describe('Studio selection and restored progress', () => {
  it('initially selects only unsent images', () => {
    expect(selectedImageIds(snapshot.images, null)).toEqual([12])
  })

  it('does not repopulate an explicitly empty selection after a poll', () => {
    expect(selectedImageIds([...snapshot.images], new Set())).toEqual([])
  })

  it('keeps a sent image downloadable but never sends it again', () => {
    const selected = new Set([11, 12, 999])
    expect(selectedImageIds(snapshot.images, selected)).toEqual([11, 12])
    expect(selectedImageIds(snapshot.images, selected, true)).toEqual([12])
    expect(selectedImageIds(snapshot.images.map((image) => ({ ...image, sent: true })), selected, true)).toEqual([])
  })

  it('does not select new results merely because the user selected earlier ones', () => {
    expect(selectedImageIds(snapshot.images, new Set([11]))).toEqual([11])
  })

  it('uses server start time when reopening, not time since panel mount', () => {
    expect(elapsedSeconds({ ...snapshot, finishedAt: null }, Date.parse('2026-01-15T12:00:00Z'))).toBe(480)
  })

  it('uses created time while queued and freezes at server finish time', () => {
    expect(elapsedSeconds({ ...snapshot, startedAt: null, finishedAt: null }, Date.parse('2026-01-15T12:00:00Z'))).toBe(600)
    expect(elapsedSeconds(snapshot, Date.parse('2026-01-16T12:00:00Z'))).toBe(180)
  })

  it('handles unknown times and clock skew without inventing progress', () => {
    expect(elapsedSeconds({ createdAt: 'invalid', startedAt: null, finishedAt: null }, 0)).toBeNull()
    expect(elapsedSeconds({ ...snapshot, finishedAt: null }, 0)).toBe(0)
    expect(formatDuration(125)).toBe('2분 5초')
    expect(formatDuration(60)).toBe('1분')
  })

  it('only treats queued and running as active polling states', () => {
    expect(['queued', 'running', 'done', 'failed', 'unknown'].filter(isActive)).toEqual(['queued', 'running'])
  })
})

describe('Studio server-rendered UI', () => {
  it('shows actual saved count, partial feedback, and usage without an unverified model price', () => {
    const html = panel()
    expect(html).toContain('완료 2장')
    expect(html).not.toContain('완료 4장')
    expect(html).toContain('요청 4장 중 2장이 저장되었습니다.')
    expect(html).toContain('요금은 Azure 사용량에서 확인')
    expect(html).not.toContain('출력 토큰 기준 추정')
    expect(html).not.toContain('실제 $')
  })

  it('separates enlarge buttons from checkboxes and uses human result labels', () => {
    const html = panel()
    const inputs = html.match(/<input\b[^>]*>/g) ?? []
    expect(inputs).toHaveLength(2)
    expect(inputs.filter((input) => input.includes('checked'))).toHaveLength(1)
    expect(html).toContain('결과 1 크게 비교')
    expect(html).toContain('결과 2 선택')
    expect((html.match(/<button\b[^>]*>[^]*?<\/button>/g) ?? []).every((button) => !button.includes('<input'))).toBe(true)
    expect(html).not.toContain('long-hashed-generated-name')
    expect(html).not.toContain('object-cover')
  })

  it('explains deduplicated sends and keeps the download contract', () => {
    const html = panel()
    expect(html).toContain('이미 보낸 이미지는 중복 추가하지 않습니다.')
    expect(html).toContain('/api/studio/download?job=7&amp;e=1234&amp;s=synthetic-token&amp;ids=12')
  })

  it('does not preselect already sent results or enable another send', () => {
    const html = panel({ images: snapshot.images.map((image) => ({ ...image, sent: true })) })
    expect(html).toContain('모든 이미지를 이미 미디어로 보냈습니다.')
    expect(html).not.toContain('checked=""')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?미디어로 보내기<\/button>/)
  })

  it('keeps failed job source, prompt and explicit retry accessible without calling retry', () => {
    const html = panel({ status: 'failed', error: '시간초과', canRetry: true, images: [] })
    expect(html).toContain('시간초과')
    expect(html).toContain(snapshot.prompt)
    expect(html).toContain('원본 크게 보기')
    expect(html).toContain('다시 생성...')
    expect(html).toContain('저장된 결과 이미지가 없습니다.')
  })

  it('does not describe an unqueried job as generating or failed', () => {
    const html = renderToStaticMarkup(<JobPanel jobId={99} onSnapshots={noop} onCreated={noop} />)
    expect(html).toContain('조회 중')
    expect(html).not.toContain('생성 중')
    expect(html).not.toContain('생성 실패')
  })

  it('renders a non-selectable source tile with uncropped preview', () => {
    const html = renderToStaticMarkup(<SourceTile source={snapshot.source} />)
    expect(html).toContain('원본 크게 보기')
    expect(html).toContain('object-contain')
    expect(html).not.toContain('checkbox')
  })

  it('compares full-resolution URLs side by side in a labeled native dialog', () => {
    const html = renderToStaticMarkup(<ImageComparison source={snapshot.source} result={{ ...snapshot.images[0], label: '결과 1' }} onClose={noop} />)
    expect(html).toContain('<dialog')
    expect(html).toContain('aria-labelledby=')
    expect(html).toContain('grid-cols-2')
    expect(html).toContain('닫기 (Esc)')
    const images = html.match(/<img\b[^>]*>/g) ?? []
    expect(images).toHaveLength(2)
    expect(images.every((image) => image.includes('object-contain'))).toBe(true)
    expect(images[0]).toContain('source-full')
    expect(images[1]).toContain('full-1')
  })

  it('uses a plain submit handler rather than a React auto-reset action', () => {
    const html = renderToStaticMarkup(<StudioForm models={[{ deployment: 'configured', model: 'configured' }]} disabled={false} onCreated={noop} />)
    const form = html.match(/<form\b[^>]*>/)?.[0]
    expect(form).toBeDefined()
    expect(form).not.toContain('action=')
    expect(html).toContain('type="file"')
    expect(html).toContain('20MB')
    expect(html).toContain('40MB')
    expect(html).toContain('실시간 조회하지 않습니다.')
  })

  it('shows failed/running history details and avoids duplicating the current panel', () => {
    const jobs: JobHistoryView[] = ['failed', 'running'].map((status, index) => ({
      id: index + 1, status: status as JobSnapshot['status'], count: 4, imageCount: 0,
      model: 'configured', quality: 'high', prompt: '저장된 프롬프트', sourceName: 'source.png',
      error: status === 'failed' ? '실패 사유' : null, outputTokens: null, when: '방금',
    }))
    const html = renderToStaticMarkup(<JobHistory jobs={jobs} snapshots={{}} currentId={2} onSnapshots={noop} onCreated={noop} onDeleted={noop} />)
    expect(html).toContain('상세 보기')
    expect(html).toContain('위에서 이 작업을 보고 있습니다.')
    expect(html).not.toContain('aria-label="생성 #2 상세"')
  })
})
