import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { builtinEnvironments, type EnvironmentReturn } from 'vitest/environments'
import { UploadForm } from '../src/app/media/upload-form'
import type { UploadResult } from '../src/app/media/actions'

const actions = vi.hoisted(() => ({
  uploadMedia: vi.fn(), scanNow: vi.fn(),
  scanProgressAction: vi.fn(async () => ({ running: false, step: null, startedAt: null, last: null })),
}))
vi.mock('../src/app/media/actions', () => actions)
vi.mock('../src/components/dashboard-status', () => ({ useDashboardStatus: () => actions.scanProgressAction }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/lib/media/upload-rules', async () => import('../src/lib/media/upload-rules'))

// Keep the shared memory-DB setup in node/SSR mode, then mount against a local DOM.
let dom: EnvironmentReturn
let screen: ReturnType<typeof render>
beforeAll(async () => { dom = await builtinEnvironments.jsdom.setup(globalThis, {}) })
afterAll(async () => { await dom.teardown(globalThis) })

function deferred() {
  let resolve!: (result: UploadResult) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<UploadResult>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function choose(files: File[]) {
  const input = screen.getByLabelText('사진·비디오 추가') as HTMLInputElement
  fireEvent.change(input, { target: { files } })
  return input
}

function sent(index: number) {
  const data = actions.uploadMedia.mock.calls[index][1] as FormData
  return { files: data.getAll('files'), keys: JSON.parse(data.get('upload_keys') as string), subject: data.get('subject') }
}

beforeEach(() => {
  vi.useRealTimers()
  actions.uploadMedia.mockReset()
  actions.scanNow.mockReset()
})
afterEach(cleanup)

describe('mounted upload retries', () => {
  it('locks the submitted subject after a lost response and retries the exact files and keys until confirmed', async () => {
    const first = deferred()
    const retry = deferred()
    actions.uploadMedia.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
    screen = render(<UploadForm />)
    const file = new File(['synthetic image'], 'photo.png', { type: 'image/png' })
    const input = choose([file])
    const person = screen.getByRole('radio', { name: /인물 있음/ }) as HTMLInputElement
    const scene = screen.getByRole('radio', { name: /인물 없음/ }) as HTMLInputElement
    fireEvent.click(person)
    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    const original = sent(0)
    expect(original).toMatchObject({ files: [file], subject: 'person' })
    expect(original.keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(input.disabled).toBe(true)
    expect(scene.matches(':disabled')).toBe(true)
    expect((screen.getByRole('button', { name: 'photo.png 선택 제거' }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => first.reject(new Error('Lost response after registration')))
    expect(screen.getByRole('status').textContent).toContain('업로드 결과를 확인하지 못했습니다')
    expect(screen.getByRole('button', { name: 'photo.png 선택 제거' })).toBeDefined()
    expect(screen.getByText(/저장 여부가 확인되지 않은 업로드/)).toBeDefined()
    expect(input.disabled).toBe(false)
    expect(scene.matches(':disabled')).toBe(true)
    fireEvent.click(scene)
    expect(person.checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    expect(sent(1)).toEqual(original)
    await act(async () => retry.resolve({ ok: true, message: 'confirmed', files: [
      { index: 0, name: file.name, ok: true, message: 'already saved', assetId: 17 },
    ] }))
    expect(screen.queryByRole('button', { name: 'photo.png 선택 제거' })).toBeNull()
    expect(scene.matches(':disabled')).toBe(false)
    fireEvent.click(scene)
    expect(scene.checked).toBe(true)
    expect(actions.uploadMedia).toHaveBeenCalledTimes(2)
  })

  it('removes only confirmed indices on partial success and retains failed-file metadata for retry', async () => {
    const first = deferred()
    const retry = deferred()
    actions.uploadMedia.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
    screen = render(<UploadForm />)
    const files = [new File(['first'], 'same.png'), new File(['second'], 'same.png')]
    choose(files)
    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    const original = sent(0)
    await act(async () => first.resolve({ ok: false, message: 'partial', files: [
      { index: 0, name: 'same.png', ok: true, message: 'saved', assetId: 1 },
      { index: 1, name: 'same.png', ok: false, message: 'storage failed' },
    ] }))
    expect(screen.getAllByRole('button', { name: 'same.png 선택 제거' })).toHaveLength(1)
    expect(screen.getByText(/재시도할 파일이 남아 있습니다/)).toBeDefined()
    expect(screen.queryByText(/저장 여부가 확인되지 않은 업로드/)).toBeNull()
    const person = screen.getByRole('radio', { name: /인물 있음/ }) as HTMLInputElement
    expect(person.matches(':disabled')).toBe(true)
    fireEvent.click(person)
    expect(person.checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    expect(sent(1)).toEqual({ files: [files[1]], keys: [original.keys[1]], subject: 'scene' })
    await act(async () => retry.resolve({ ok: true, message: 'confirmed', files: [
      { index: 0, name: 'same.png', ok: true, message: 'saved', assetId: 2 },
    ] }))
    expect(screen.queryByRole('button', { name: 'same.png 선택 제거' })).toBeNull()
    expect(person.matches(':disabled')).toBe(false)
  })

  it('does not unlock an uncertain request merely because a later retry returns a structured failure', async () => {
    const first = deferred()
    const retry = deferred()
    actions.uploadMedia.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
    screen = render(<UploadForm />)
    choose([new File(['synthetic'], 'photo.png')])
    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    await act(async () => first.reject(new Error('Unknown outcome')))
    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    await act(async () => retry.resolve({ ok: false, message: 'cannot verify receipt', files: [
      { index: 0, name: 'photo.png', ok: false, message: 'legacy receipt unavailable' },
    ] }))
    expect(sent(1)).toEqual(sent(0))
    expect(screen.getByRole('radio', { name: /인물 있음/ }).matches(':disabled')).toBe(true)
    expect(screen.getByText(/저장 여부가 확인되지 않은 업로드/)).toBeDefined()
    expect(screen.getByRole('button', { name: 'photo.png 선택 제거' })).toBeDefined()
  })

  it('allows explicit abandonment without claiming to delete an already saved upload', async () => {
    const first = deferred()
    actions.uploadMedia.mockReturnValueOnce(first.promise)
    screen = render(<UploadForm />)
    choose([new File(['synthetic'], 'photo.png')])
    fireEvent.click(screen.getByRole('button', { name: '업로드' }))
    await act(async () => first.reject(new Error('Unknown outcome')))
    expect(screen.getByText(/선택 제거는 재시도를 포기할 뿐, 이미 저장된 파일을 삭제하지 않습니다/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'photo.png 선택 제거' }))
    expect(screen.queryByRole('button', { name: 'photo.png 선택 제거' })).toBeNull()
    expect(screen.getByRole('radio', { name: /인물 있음/ }).matches(':disabled')).toBe(false)
    expect(actions.uploadMedia).toHaveBeenCalledTimes(1)
    expect(actions.scanNow).not.toHaveBeenCalled()
  })
})
