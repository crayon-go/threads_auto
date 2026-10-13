// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ScanStep } from '../src/lib/services/media-manager'

const mocks = vi.hoisted(() => ({
  scan: vi.fn(), refresh: vi.fn(), startAction: vi.fn(), progressAction: vi.fn(),
}))
vi.mock('@/lib/services/media-manager', () => ({ scanInbox: mocks.scan }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }))
vi.mock('../src/app/media/actions', () => ({ scanNow: mocks.startAction, scanProgressAction: mocks.progressAction }))
vi.mock('../src/components/dashboard-status', () => ({ useDashboardStatus: () => mocks.progressAction }))

const { runScan, scanProgress, startScan, scanMessage } = await import('../src/lib/services/inbox-scan')
const { ScanButton } = await import('../src/app/media/scan-button')

beforeEach(() => {
  vi.useRealTimers()
  for (const m of Object.values(mocks)) m.mockReset()
})
afterEach(cleanup)

it('reports rejected files even when the scan did not add or lose any files', () => {
  expect(scanMessage({ added: 0, missing: 0, skipped: [], rejected: [{ filename: 'broken.jpg', reason: '손상된 사진' }] }))
    .toEqual({ ok: false, message: '스캔 완료. 게시 불가 1개 — 손상된 사진' })
})

it('does not report an unreadable folder as a successful unchanged scan', () => {
  expect(scanMessage({ added: 0, missing: 0, skipped: [], rejected: [], errors: ['inbox 폴더를 읽지 못했습니다.'] }))
    .toMatchObject({ ok: false, message: expect.stringContaining('확인 실패 1건') })
})

it('runs one scan at a time in the background and reports how far it got', async () => {
  let report!: (s: ScanStep) => void
  let finish!: () => void
  mocks.scan.mockImplementation((onStep: (s: ScanStep) => void) => {
    report = onStep
    return new Promise((done) => { finish = () => done({ added: 2, missing: 0, skipped: [], rejected: [] }) })
  })
  expect(startScan()).toMatchObject({ running: true, step: null })
  await vi.waitFor(() => expect(mocks.scan).toHaveBeenCalledOnce())
  report({ phase: 'new', done: 3, total: 10, added: 2, current: 'IMG_0003.jpg' })
  expect(scanProgress()).toMatchObject({ running: true, step: { phase: 'new', done: 3, total: 10, current: 'IMG_0003.jpg' } })
  // 10분마다 도는 스캔 잡이 겹쳐도 새로 돌지 않는다
  const again = runScan()
  expect(mocks.scan).toHaveBeenCalledOnce()
  finish()
  await again
  expect(scanProgress()).toMatchObject({ running: false, last: { ok: true, message: '스캔 완료 — 신규 2개.' } })
})

it('shows the phase, count, and current file while scanning, then the result', async () => {
  const running = { running: true, startedAt: new Date().toISOString(), last: null, step: { phase: 'new', done: 12, total: 300, added: 10, current: 'IMG_0012.jpg' } }
  mocks.progressAction.mockResolvedValueOnce({ running: false, step: null, startedAt: null, last: null })
  mocks.startAction.mockResolvedValueOnce(running)
  render(<ScanButton />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'inbox 다시 스캔' })) })
  expect(screen.getByText('새 파일 등록')).toBeDefined()
  expect(screen.getByText('12 / 300')).toBeDefined()
  expect(screen.getByText('새로 등록 10개')).toBeDefined()
  expect(screen.getByText('IMG_0012.jpg')).toBeDefined()
  expect((screen.getByRole('button', { name: /스캔 중/ }) as HTMLButtonElement).disabled).toBe(true)

  mocks.progressAction.mockResolvedValue({ running: false, step: null, startedAt: null, last: { ok: true, message: '스캔 완료 — 신규 300개.', finishedAt: '' } })
  await act(async () => { await new Promise((r) => setTimeout(r, 1100)) })
  expect(screen.getByText('스캔 완료 — 신규 300개.')).toBeDefined()
  expect(mocks.refresh).toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'inbox 다시 스캔' })).toBeDefined()
})
