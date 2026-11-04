// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react/pure'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { JobHistory, type JobHistoryView } from '../src/app/studio/job-history'
import { JobPanel } from '../src/app/studio/job-panel'
import { StudioForm } from '../src/app/studio/studio-form'
import type * as StudioActions from '../src/app/studio/actions'
import type { ActionResult, StartResult } from '../src/app/studio/actions'
import type { JobSnapshot } from '../src/lib/services/studio-snapshot'

const actions = vi.hoisted(() => ({
  pollJob: vi.fn<typeof StudioActions.pollJob>(),
  pollJobs: vi.fn<typeof StudioActions.pollJobs>(),
  startGeneration: vi.fn<typeof StudioActions.startGeneration>(),
  sendSelectedToInbox: vi.fn<typeof StudioActions.sendSelectedToInbox>(),
  retryGeneration: vi.fn<typeof StudioActions.retryGeneration>(),
  deleteJobAction: vi.fn<typeof StudioActions.deleteJobAction>(),
}))
const router = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('../src/app/studio/actions', () => actions)
vi.mock('../src/components/use-studio-status', () => ({ useStudioStatus: () => actions.pollJobs, useStudioJobStatus: () => actions.pollJob }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/media/upload-rules', () => import('../src/lib/media/upload-rules'))

const noop = () => {}
const createObjectURL = vi.fn(() => 'blob:synthetic-source')
const revokeObjectURL = vi.fn()
const showModal = vi.fn(function (this: HTMLDialogElement) {
  this.open = true
  this.querySelector<HTMLButtonElement>('button')?.focus()
})
const close = vi.fn(function (this: HTMLDialogElement) { this.open = false })
const browserMocks = [
  { target: URL, key: 'createObjectURL', value: createObjectURL },
  { target: URL, key: 'revokeObjectURL', value: revokeObjectURL },
  { target: HTMLDialogElement.prototype, key: 'showModal', value: showModal },
  { target: HTMLDialogElement.prototype, key: 'close', value: close },
].map((mock) => ({ ...mock, original: Object.getOwnPropertyDescriptor(mock.target, mock.key) }))

beforeAll(() => {
  for (const mock of browserMocks) Object.defineProperty(mock.target, mock.key, { configurable: true, value: mock.value })
})
afterAll(() => {
  for (const mock of browserMocks) {
    if (mock.original) Object.defineProperty(mock.target, mock.key, mock.original)
    else Reflect.deleteProperty(mock.target, mock.key)
  }
})
beforeEach(() => {
  vi.useFakeTimers()
  for (const action of Object.values(actions)) {
    action.mockReset()
    action.mockImplementation(async () => { throw new Error('Unexpected mocked Studio action') })
  }
  router.refresh.mockClear()
})
afterEach(() => {
  cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
  expect(actions.retryGeneration).not.toHaveBeenCalled()
  expect(actions.deleteJobAction).not.toHaveBeenCalled()
})

function snapshot(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    id: 2, status: 'running', count: 2, error: null, outputTokens: null,
    outDir: 'media/studio/synthetic', model: 'model-a', quality: 'high', prompt: '원본 유지',
    createdAt: '2026-01-15T11:50:00Z', startedAt: '2026-01-15T11:52:00Z', finishedAt: null,
    retryOf: null, canRetry: false,
    source: { name: 'source.png', previewUrl: '/synthetic/source-preview', fullUrl: '/synthetic/source-full' },
    images: [
      { id: 11, filename: 'result-1.png', previewUrl: '/synthetic/preview-1', fullUrl: '/synthetic/full-1', sent: false },
      { id: 12, filename: 'result-2.png', previewUrl: '/synthetic/preview-2', fullUrl: '/synthetic/full-2', sent: false },
    ],
    download: { expires: 1234, token: 'synthetic-token' },
    ...overrides,
  }
}

function historyJob(id: number): JobHistoryView {
  return { id, status: 'running', count: 2, imageCount: 0, model: 'model-a', quality: 'high',
    prompt: `작업 ${id}`, sourceName: 'source.png', error: null, outputTokens: null, when: '방금' }
}

function history(jobs: JobHistoryView[]) {
  return <JobHistory jobs={jobs} snapshots={{}} currentId={null} onSnapshots={noop} onCreated={noop} onDeleted={noop} />
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function advance(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

describe('Studio mounted interactions (mocked actions only)', () => {
  it('excludes missing A once and continues B despite stale props and a later new job ID', async () => {
    const jobs = [historyJob(1), historyJob(2)]
    actions.pollJobs.mockImplementation(async (ids) => ids.filter((id) => id !== 1).map((id) => snapshot({ id })))
    const view = render(history(jobs))
    await advance(3000)
    expect(actions.pollJobs).toHaveBeenLastCalledWith([1, 2])
    expect(router.refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('#1')).toBeNull()

    await advance(3000)
    expect(actions.pollJobs).toHaveBeenLastCalledWith([2])
    view.rerender(history(jobs.map((job) => ({ ...job }))))
    await advance(3000)
    expect(actions.pollJobs).toHaveBeenLastCalledWith([2])
    // A late refresh can omit and then reintroduce A; only the new ID joins the batch.
    view.rerender(history([historyJob(2)]))
    view.rerender(history([historyJob(1), historyJob(2), historyJob(3)]))
    await advance(3000)
    expect(actions.pollJobs).toHaveBeenLastCalledWith([2, 3])
    expect(router.refresh).toHaveBeenCalledTimes(1)
    expect(actions.pollJobs.mock.calls.slice(1).every(([ids]) => !ids.includes(1))).toBe(true)
  })

  it('stops after three batch errors and manual retry polls survivors without readding missing IDs', async () => {
    actions.pollJobs.mockResolvedValueOnce([snapshot()]).mockRejectedValue(new Error('synthetic offline'))
    render(history([historyJob(1), historyJob(2)]))
    await advance(3000)
    await advance(3000)
    await advance(3000)
    await advance(6000)
    expect(actions.pollJobs).toHaveBeenCalledTimes(4)
    expect(screen.getByText(/자동 조회를 멈췄습니다/)).toBeDefined()
    await advance(60000)
    expect(actions.pollJobs).toHaveBeenCalledTimes(4)

    actions.pollJobs.mockResolvedValue([snapshot()])
    fireEvent.click(screen.getByRole('button', { name: '다시 조회' }))
    await advance()
    expect(actions.pollJobs).toHaveBeenCalledTimes(5)
    expect(actions.pollJobs).toHaveBeenLastCalledWith([2])
    expect(screen.queryByText(/자동 조회를 멈췄습니다/)).toBeNull()
    await advance(3000)
    expect(actions.pollJobs).toHaveBeenCalledTimes(6)
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('ignores a panel response after unmount and schedules no further polling', async () => {
    const response = deferred<JobSnapshot | null>()
    actions.pollJob.mockReturnValue(response.promise)
    const onSnapshots = vi.fn()
    const view = render(<JobPanel jobId={2} onSnapshots={onSnapshots} onCreated={noop} />)
    expect(actions.pollJob).toHaveBeenCalledTimes(1)
    view.unmount()
    await act(async () => { response.resolve(snapshot()) })
    await advance(60000)
    expect(onSnapshots).not.toHaveBeenCalled()
    expect(actions.pollJob).toHaveBeenCalledTimes(1)
  })

  it('removes installed polling and elapsed timers on unmount before test cleanup', async () => {
    const baseline = vi.getTimerCount()
    actions.pollJob.mockResolvedValue(snapshot())
    const onSnapshots = vi.fn()
    const onCreated = vi.fn()
    const view = render(<JobPanel jobId={2} onSnapshots={onSnapshots} onCreated={onCreated} />)
    await advance()
    expect(actions.pollJob).toHaveBeenCalledTimes(1)
    expect(onSnapshots).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(baseline + 2)

    view.unmount()
    expect(vi.getTimerCount()).toBe(baseline)
    const callCounts = Object.values(actions).map((action) => action.mock.calls.length)
    // Advance here, before afterEach can hide leaked timers with clearAllTimers().
    await advance(60000)
    expect(vi.getTimerCount()).toBe(baseline)
    expect(Object.values(actions).map((action) => action.mock.calls.length)).toEqual(callCounts)
    expect(onSnapshots).toHaveBeenCalledTimes(1)
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('keeps a deselect-all choice when a running poll returns a new image array and completes', async () => {
    actions.pollJob.mockResolvedValueOnce(snapshot()).mockResolvedValue(snapshot({ status: 'done' }))
    render(<JobPanel jobId={2} onSnapshots={noop} onCreated={noop} />)
    await advance()
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').every((input) => input.checked)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '선택 해제' }))
    await advance(3000)
    expect(actions.pollJob).toHaveBeenCalledTimes(2)
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').every((input) => !input.checked)).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '미디어로 보내기' }).disabled).toBe(true)
    await advance(30000)
    expect(actions.pollJob).toHaveBeenCalledTimes(2)
  })

  it('selects the configured primary deployment before an old secondary without starting work', () => {
    render(<StudioForm models={[
      { deployment: 'gpt-image-2.5-sunburst', model: 'gpt-image-2.5-sunburst' },
      { deployment: 'gpt-image-2', model: 'gpt-image-2' },
    ]} disabled={false} onCreated={noop} />)
    const model = screen.getByLabelText<HTMLSelectElement>('모델')
    expect(model.value).toBe('gpt-image-2.5-sunburst')
    expect(new FormData(model.closest('form')!).get('model')).toBe('gpt-image-2.5-sunburst')
    expect(screen.getByText(/유료 작업입니다/).textContent).not.toContain('$')
    fireEvent.change(model, { target: { value: 'gpt-image-2' } })
    expect(model.value).toBe('gpt-image-2')
    expect(actions.startGeneration).not.toHaveBeenCalled()
  })

  it('retains file and every field after failed/unknown submission and reuses request_id until input changes', async ({ onTestFinished }) => {
    const reset = vi.spyOn(HTMLFormElement.prototype, 'reset')
    onTestFinished(() => reset.mockRestore())
    const first = deferred<StartResult>()
    const second = deferred<StartResult>()
    actions.startGeneration.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValue({ ok: false, message: 'synthetic failure' })
    const onCreated = vi.fn()
    const view = render(<StudioForm models={[{ deployment: 'model-a', model: 'a' }, { deployment: 'model-b', model: 'b' }]} disabled={false} onCreated={onCreated} />)
    const file = new File(['synthetic png'], 'source.png', { type: 'image/png' })
    const fileInput = screen.getByLabelText<HTMLInputElement>('원본 이미지')
    fireEvent.change(fileInput, { target: { files: [file] } })
    const fields = [
      { label: '프롬프트', value: '다른 구도, 원본 유지' }, { label: '모델', value: 'model-b' },
      { label: '품질', value: 'medium' }, { label: '장수', value: '3' }, { label: '저장 폴더', value: 'test-folder' },
    ]
    for (const field of fields) fireEvent.change(screen.getByLabelText(field.label), { target: { value: field.value } })
    const form = fileInput.closest('form')!
    // The synthetic files property survives native reset, so observe reset independently.
    const resetEvent = vi.fn()
    form.addEventListener('reset', resetEvent)
    onTestFinished(() => form.removeEventListener('reset', resetEvent))
    act(() => { fireEvent.submit(form); fireEvent.submit(form) })
    expect(actions.startGeneration).toHaveBeenCalledTimes(1)
    expect(fileInput.closest('fieldset')?.disabled).toBe(true)
    const data = actions.startGeneration.mock.calls[0][1]
    const requestId = data.get('request_id')
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(data.get('image')).toBe(file)
    expect(['prompt', 'model', 'quality', 'count', 'folder'].map((key) => data.get(key))).toEqual(fields.map((field) => field.value))

    await act(async () => { first.resolve({ ok: false, message: 'synthetic failure' }) })
    expect(reset).not.toHaveBeenCalled()
    expect(resetEvent).not.toHaveBeenCalled()
    expect(fileInput.files?.[0]).toBe(file)
    expect(fileInput.closest('fieldset')?.disabled).toBe(false)
    for (const field of fields) expect(screen.getByLabelText<HTMLInputElement>(field.label).value).toBe(field.value)
    expect(screen.getByRole('button', { name: '같은 요청 다시 확인' })).toBeDefined()
    // fireEvent's synthetic FileList does not satisfy jsdom's native file validity check.
    fireEvent.submit(form)
    expect(actions.startGeneration.mock.calls[1][1].get('request_id')).toBe(requestId)
    expect([...actions.startGeneration.mock.calls[1][1].entries()]).toEqual([...data.entries()])
    await act(async () => { second.reject(new Error('synthetic lost response')) })
    expect(reset).not.toHaveBeenCalled()
    expect(resetEvent).not.toHaveBeenCalled()
    expect(fileInput.files?.[0]).toBe(file)
    for (const field of fields) expect(screen.getByLabelText<HTMLInputElement>(field.label).value).toBe(field.value)
    fireEvent.submit(form)
    await advance()
    expect(actions.startGeneration.mock.calls[2][1].get('request_id')).toBe(requestId)
    expect([...actions.startGeneration.mock.calls[2][1].entries()]).toEqual([...data.entries()])
    fireEvent.change(screen.getByLabelText('저장 폴더'), { target: { value: 'changed-folder' } })
    fireEvent.submit(form)
    await advance()
    expect(actions.startGeneration.mock.calls[3][1].get('request_id')).not.toBe(requestId)
    expect(reset).not.toHaveBeenCalled()
    expect(resetEvent).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    view.unmount()
    expect(createObjectURL).toHaveBeenCalledWith(file)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-source')
  })

  it('blocks two send clicks before rerender and sends only unsent IDs', async () => {
    const done = snapshot({ status: 'done' })
    done.images[0].sent = true
    actions.pollJob.mockResolvedValue(done)
    const response = deferred<ActionResult>()
    actions.sendSelectedToInbox.mockReturnValue(response.promise)
    render(<JobPanel jobId={2} onSnapshots={noop} onCreated={noop} />)
    await advance()
    fireEvent.click(screen.getByRole('button', { name: '전체 선택' }))
    const button = screen.getByRole('button', { name: '미디어로 보내기 (1장)' })
    act(() => { fireEvent.click(button); fireEvent.click(button) })
    expect(actions.sendSelectedToInbox).toHaveBeenCalledTimes(1)
    expect(actions.sendSelectedToInbox).toHaveBeenCalledWith([12])
    await act(async () => { response.resolve({ ok: true, message: '전송 확인', sentIds: [12] }) })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '미디어로 보내기' }).disabled).toBe(true)
    expect(screen.getByText(/선택한 이미지는 이미 미디어로 보냈습니다/)).toBeDefined()
    expect(screen.getByRole('link', { name: '2장 내려받기 (ZIP)' }).getAttribute('href')).toContain('ids=11,12')
  })

  it('compares large full URLs without cropping and restores focus after native Escape cancellation', async () => {
    actions.pollJob.mockResolvedValue(snapshot({ status: 'done' }))
    render(<JobPanel jobId={2} onSnapshots={noop} onCreated={noop} />)
    await advance()
    const trigger = screen.getByRole('button', { name: '결과 1 크게 비교' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '원본과 결과 1 비교' })
    const images = within(dialog).getAllByRole('img')
    expect(images.map((image) => image.getAttribute('src'))).toEqual(['/synthetic/source-full', '/synthetic/full-1'])
    expect(images.every((image) => image.classList.contains('object-contain'))).toBe(true)
    expect(images[0].parentElement?.classList.contains('h-[76vh]')).toBe(true)
    expect(dialog.querySelector('.grid-cols-2')).not.toBeNull()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '닫기 (Esc)' }))
    // jsdom does not implement the browser's Escape default action, which dispatches cancel.
    fireEvent.keyDown(dialog, { key: 'Escape' })
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(close).toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)
  })
})
