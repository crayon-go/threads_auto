// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { db } from './setup'
import { menuWorkStatus } from '../src/lib/services/menu-work-status'
import { runtimeWork, trackMenuWork } from '../src/lib/services/menu-work'
import { MenuWorkProvider } from '../src/components/menu-work'
import { AppShell } from '../src/components/app-shell'

const read = vi.hoisted(() => vi.fn())
vi.mock('../src/components/dashboard-status', () => ({ useDashboardStatus: () => read }))
vi.mock('next/navigation', () => ({ usePathname: () => '/media', useSearchParams: () => new URLSearchParams() }))
afterEach(() => { cleanup(); globalThis.__threadsAutoMenuWork = undefined })

it('shows queued reply publication during gap waiting and clears completed jobs without counting approval backlog', () => {
  db.prepare("INSERT INTO posts(type,status,publish_requested_at) VALUES ('reply','approved','2026-01-15T12:00:00Z'),('reply','pending',NULL)").run()
  const work = menuWorkStatus()
  expect(work['/reply-queue']).toContain('답글 게시 1개')
  expect(work['/reply-queue']).toContain('간격 대기')
  expect(work['/my-replies']).toBe(work['/reply-queue'])
  db.prepare("UPDATE posts SET status='published',publish_requested_at=NULL WHERE status='approved'").run()
  expect(menuWorkStatus()).toEqual({})
})

it('maps draft generation, Studio and runtime collectors to the relevant menus', () => {
  db.prepare("INSERT INTO incoming_replies(threads_reply_id,draft_requested_at) VALUES ('synthetic','2026-01-15T12:00:00Z')").run()
  db.prepare("INSERT INTO studio_jobs(source_path,source_name,prompt,model,out_dir) VALUES ('/synthetic/source','test','prompt','model','/synthetic/out')").run()
  runtimeWork().scan = 1
  runtimeWork().comments = 1
  runtimeWork().metrics = 1
  const work = menuWorkStatus()
  expect(work['/reply-queue']).toBe('답글 초안 생성 1개')
  expect(work['/replies']).toContain('댓글 수집 중')
  expect(work['/media']).toBe('폴더 스캔 중')
  expect(work['/analytics']).toBe('지표 수집 중')
  expect(work['/studio']).toBe('이미지 생성 1개')
})

it('tracks concurrent runtime work and releases counters even after failure', async () => {
  let finish!: () => void
  const running = trackMenuWork('metrics', () => new Promise<void>((resolve) => { finish = resolve }))
  expect(runtimeWork().metrics).toBe(1)
  await expect(trackMenuWork('metrics', async () => { throw new Error('failed') })).rejects.toThrow('failed')
  expect(runtimeWork().metrics).toBe(1)
  finish()
  await running
  expect(runtimeWork().metrics).toBe(0)
})

it('updates menu work badges through one status poll while retaining counts', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  read.mockResolvedValue({})
  render(<MenuWorkProvider initial={{ '/reply-queue': '답글 게시 3개 (게시 중·간격 대기 포함)', '/studio': '이미지 생성 1개' }}>
    <AppShell pendingCount={{ posts: 2, replies: 3 }} mediaCounts={null} headerStatus={null}>content</AppShell>
  </MenuWorkProvider>)
  const nav = within(screen.getByRole('navigation', { name: '주요 메뉴' }))
  expect(nav.getByRole('link', { name: /답글 승인 큐.*작업 중.*3/ }).textContent).toContain('작업 중')
  expect(nav.getByRole('link', { name: /이미지 생성.*작업 중/ })).toBeDefined()
  expect(nav.getByRole('link', { name: '메시지 승인 큐2' })).toBeDefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(read).toHaveBeenCalledExactlyOnceWith('menu')
  expect(nav.queryByText('작업 중')).toBeNull()
  expect(nav.getByRole('link', { name: '답글 승인 큐3' })).toBeDefined()
})
