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
    ? <PersonaForm persona={{ id: 1, name: 'Test', age: null, job: null, tone: null, interests: null,
        bio: null, system_prompt_extra: null, updated_at: '' }} />
    : <ScheduleForm settings={DEFAULT_SETTINGS} />)
  const input = screen.getByLabelText(kind === 'persona' ? '배경 서사' : '변형 프롬프트') as HTMLTextAreaElement
  fireEvent.input(input, { target: { value: 'Keep this unsaved input' } })
  const form = input.closest('form')!
  await act(async () => { fireEvent.submit(form) })
  expect(input.value).toBe('Keep this unsaved input')
  expect(screen.getByText('Synthetic validation error')).toBeDefined()
  await act(async () => { fireEvent.submit(form) })
  expect(input.value).toBe('Keep this unsaved input')
  expect(screen.getByText(/저장 응답을 확인하지 못했습니다/)).toBeDefined()
  expect((save.mock.calls[1][1] as FormData).get(input.name)).toBe('Keep this unsaved input')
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
