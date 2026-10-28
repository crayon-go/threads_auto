// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GeneratePanel } from '../src/app/queue/generate-panel'
import { GENERATE_STORAGE_KEY } from '../src/app/queue/generate-storage'

const actions = vi.hoisted(() => ({ generatePostAction: vi.fn(), rememberGenerateOptions: vi.fn() }))
vi.mock('../src/app/queue/actions', () => actions)

beforeEach(() => {
  vi.useRealTimers()
  sessionStorage.clear()
  actions.generatePostAction.mockReset()
  actions.rememberGenerateOptions.mockReset().mockResolvedValue(undefined)
})
afterEach(cleanup)

const mount = () => render(<GeneratePanel claudeReady personImages={0} sceneImages={0} inboxVideos={0}
  defaults={{ angle: '', media: 'none', voice: '' }} />)

it('retains the original payload and request key after an unknown result, then rotates only after confirmation', async () => {
  actions.generatePostAction.mockRejectedValueOnce(new Error('Synthetic lost response'))
    .mockResolvedValueOnce({ ok: true, message: '이미 접수된 요청' })
    .mockResolvedValueOnce({ ok: true, message: '새 요청 접수' })
  mount()
  fireEvent.change(screen.getByLabelText('소재·요청 (선택)'), { target: { value: '오늘 아침 이야기' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '주제 3개 생성' })))
  const original = actions.generatePostAction.mock.calls[0][1] as FormData
  expect(original.get('request_id')).toMatch(/^[0-9a-f-]{36}$/)
  expect(original.get('extra')).toBe('오늘 아침 이야기')
  expect((screen.getByLabelText('소재·요청 (선택)') as HTMLInputElement).value).toBe('오늘 아침 이야기')
  expect((screen.getByRole('group', { name: '첨부' }) as HTMLFieldSetElement).disabled).toBe(true)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '같은 요청 확인' })))
  expect(actions.generatePostAction.mock.calls[1][1]).toBe(original)
  expect((screen.getByRole('group', { name: '첨부' }) as HTMLFieldSetElement).disabled).toBe(false)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '주제 3개 생성' })))
  expect((actions.generatePostAction.mock.calls[2][1] as FormData).get('request_id')).not.toBe(original.get('request_id'))
})

it('preserves the extra instructions after a definitive rejection and allows correction', async () => {
  actions.generatePostAction.mockResolvedValueOnce({ ok: false, message: '사진 재고 부족' })
  mount()
  fireEvent.change(screen.getByLabelText('소재·요청 (선택)'), { target: { value: '보관할 입력' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '주제 3개 생성' })))
  expect((screen.getByLabelText('소재·요청 (선택)') as HTMLInputElement).value).toBe('보관할 입력')
  expect((screen.getByRole('group', { name: '첨부' }) as HTMLFieldSetElement).disabled).toBe(false)
  expect(screen.getByText('사진 재고 부족')).toBeDefined()
})

it('restores an unknown request after remount and retries the same key and payload', async () => {
  actions.generatePostAction.mockRejectedValueOnce(new Error('Lost reply')).mockResolvedValueOnce({ ok: true, message: '기존 요청 확인' })
  mount()
  fireEvent.change(screen.getByLabelText('소재·요청 (선택)'), { target: { value: '새로고침 후에도 유지할 소재' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '주제 3개 생성' })))
  const original = actions.generatePostAction.mock.calls[0][1] as FormData
  cleanup()
  mount()
  expect((screen.getByLabelText('소재·요청 (선택)') as HTMLInputElement).value).toBe('새로고침 후에도 유지할 소재')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '같은 요청 확인' })))
  const restored = actions.generatePostAction.mock.calls[1][1] as FormData
  expect([...restored.entries()]).toEqual([...original.entries()])
  expect(JSON.parse(sessionStorage.getItem(GENERATE_STORAGE_KEY)!).pending).toBeNull()
})

it('keeps an unsubmitted material draft across remounts', () => {
  mount()
  fireEvent.change(screen.getByLabelText('소재·요청 (선택)'), { target: { value: '아직 제출하지 않은 생각' } })
  cleanup()
  mount()
  expect((screen.getByLabelText('소재·요청 (선택)') as HTMLInputElement).value).toBe('아직 제출하지 않은 생각')
})
