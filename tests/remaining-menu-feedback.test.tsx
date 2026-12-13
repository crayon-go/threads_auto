// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { PersonaForm } from '../src/app/persona/persona-form'
import { ScheduleForm } from '../src/app/settings/schedule-form'
import { CollectButton } from '../src/app/analytics/collect-button'
import LogsPage from '../src/app/logs/page'
import { DEFAULT_SETTINGS } from '../src/lib/default-settings'
import { todaysSchedule } from '../src/lib/services/queue'
import { db } from './setup'

const actions = vi.hoisted(() => ({ persona: vi.fn(), schedule: vi.fn(), collect: vi.fn() }))
vi.mock('../src/app/persona/actions', () => ({ savePersona: actions.persona }))
vi.mock('../src/app/settings/actions', () => ({ saveSchedule: actions.schedule }))
vi.mock('../src/app/analytics/actions', () => ({ collectNow: actions.collect }))
afterEach(cleanup)

it.each(['persona', 'schedule'] as const)('keeps %s inputs and handles unsuccessful or unknown saves', async (kind) => {
  const save = actions[kind]
  save.mockReset().mockResolvedValueOnce({ ok: false, message: 'Synthetic validation error' })
    .mockRejectedValueOnce(new Error('Synthetic network error'))
  render(kind === 'persona'
    ? <PersonaForm version="captured-version" persona={{ id: 1, name: 'Test', age: null, job: null, tone: null, interests: null,
        bio: null, system_prompt_extra: null, updated_at: '' }} />
    : <ScheduleForm version="captured-version" settings={DEFAULT_SETTINGS} />)
  // 사진 변형 프롬프트는 화면에서 뺐다 (2026-12-13) — 일정 폼은 글 사이 간격으로 본다
  const typed = kind === 'persona' ? 'Keep this unsaved input' : '75'
  const input = screen.getByLabelText(kind === 'persona' ? '배경 서사' : '글 사이 최소 간격 (분)') as HTMLInputElement
  fireEvent.input(input, { target: { value: typed } })
  const form = input.closest('form')!
  await act(async () => { fireEvent.submit(form) })
  expect(input.value).toBe(typed)
  expect(screen.getByText('Synthetic validation error')).toBeDefined()
  await act(async () => { fireEvent.submit(form) })
  expect(input.value).toBe(typed)
  expect(screen.getByText(/저장 응답을 확인하지 못했습니다/)).toBeDefined()
  expect((save.mock.calls[1][1] as FormData).get(input.name)).toBe(typed)
  expect((save.mock.calls[1][1] as FormData).get('version')).toBe('captured-version')
})

it.each(['persona', 'schedule'] as const)('pairs dirty %s inputs with their version across refresh and only advances on confirmed success', async (kind) => {
  const save = actions[kind]
  save.mockReset().mockResolvedValueOnce({ ok: false, message: 'Synthetic conflict' })
    .mockResolvedValueOnce({ ok: true, message: 'Saved', version: 'committed-version' })
    .mockRejectedValueOnce(new Error('Unknown outcome'))
  const persona = { id: 1, name: 'Original', age: 30, job: 'Job', tone: 'Tone', interests: 'Interests',
    bio: 'Bio', system_prompt_extra: 'Extra', updated_at: '' }
  const view = (refreshed: boolean) => kind === 'persona'
    ? <PersonaForm version={refreshed ? 'newer-version' : 'captured-version'}
        persona={refreshed ? { ...persona, id: 2, name: 'Newer', bio: 'Newer bio' } : persona} />
    : <ScheduleForm version={refreshed ? 'newer-version' : 'captured-version'}
        settings={refreshed ? { ...DEFAULT_SETTINGS, min_gap_minutes: 90,
          posts_per_day_max: 9, auto_publish: !DEFAULT_SETTINGS.auto_publish } : DEFAULT_SETTINGS} />
  const { rerender } = render(view(false))
  const dirty = kind === 'persona' ? 'Dirty input' : '77'
  const input = screen.getByLabelText(kind === 'persona' ? '배경 서사' : '글 사이 최소 간격 (분)') as HTMLInputElement
  fireEvent.input(input, { target: { value: dirty } })
  if (kind === 'schedule') fireEvent.change(screen.getByLabelText('하루 일상글 최대'), { target: { value: '4' } })
  rerender(view(true))
  expect(input.value).toBe(dirty)
  const form = input.closest('form')!
  await act(async () => { fireEvent.submit(form) })
  const submitted = save.mock.calls[0][1] as FormData
  expect(submitted.get('version')).toBe('captured-version')
  expect(submitted.get(input.name)).toBe(dirty)
  if (kind === 'persona') {
    expect(submitted.get('persona_id')).toBe('1')
    expect(submitted.get('name')).toBe('Original')
  } else {
    expect(submitted.get('posts_per_day_max')).toBe('4')
    expect(submitted.get('auto_publish')).toBe(DEFAULT_SETTINGS.auto_publish ? 'on' : 'off')
    expect(submitted.get('image_variation_enabled')).toBe(DEFAULT_SETTINGS.image_variation_enabled ? 'on' : 'off')
    expect(submitted.get('media_screen_enabled')).toBe(DEFAULT_SETTINGS.media_screen_enabled ? 'on' : 'off')
    // 화면에 없는 변형 프롬프트는 저장값 그대로 보낸다
    expect(submitted.get('image_variation_prompt')).toBe(DEFAULT_SETTINGS.image_variation_prompt)
    expect(screen.queryByText('사진 변형 프롬프트')).toBeNull()
  }
  await act(async () => { fireEvent.submit(form) })
  expect((save.mock.calls[1][1] as FormData).get('version')).toBe('captured-version')
  rerender(view(true))
  await act(async () => { fireEvent.submit(form) })
  expect((save.mock.calls[2][1] as FormData).get('version')).toBe('committed-version')
  expect(input.value).toBe(dirty)
  expect((form.elements.namedItem('version') as HTMLInputElement).value).toBe('committed-version')
})

it('shows collection transport failure without automatically retrying', async () => {
  actions.collect.mockReset().mockRejectedValue(new Error('Synthetic failure'))
  render(<CollectButton canCallApi />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '지금 수집' })) })
  expect(screen.getByText(/바로 반복 호출하지 마세요/)).toBeDefined()
  expect(actions.collect).toHaveBeenCalledTimes(1)
})

it('counts the rolling seven-day log window correctly across legacy and ISO timestamps', async () => {
  db.exec(`INSERT INTO activity_log (at, level, category, message) VALUES
    (strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days','-1 second'), 'error', 'test', 'Too old ISO'),
    (datetime('now','-7 days','-1 second'), 'error', 'test', 'Too old legacy'),
    (strftime('%Y-%m-%dT%H:%M:%SZ','now','-6 days'), 'error', 'test', 'Recent ISO'),
    (datetime('now','-6 days'), 'error', 'test', 'Recent legacy');`)
  render(await LogsPage({ searchParams: Promise.resolve({ level: 'error' }) }))
  expect(screen.getByText('최근 7일 오류').nextElementSibling?.textContent).toBe('2')
  expect(screen.getByText('Too old ISO')).toBeDefined()
  expect(screen.getByText(/목록은 선택한 레벨의 최신 200건/)).toBeDefined()
})

it('selects the Seoul-day timeline using timestamps rather than mixed-format string ordering', () => {
  const insert = db.prepare("INSERT INTO posts (type, status, text, published_at) VALUES ('post','published',?,?)")
  insert.run('Start', '2026-01-14T15:00:00.000Z')
  insert.run('Legacy', '2026-01-15 01:00:00')
  insert.run('End', '2026-01-15T15:00:00.000Z')
  expect(todaysSchedule('2026-01-14T15:00:00Z', '2026-01-15T15:00:00Z').map((p) => p.text)).toEqual(['Start', 'Legacy'])
})
