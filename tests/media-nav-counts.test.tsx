// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { mediaNavCounts } from '../src/lib/services/media-counts'
import { AppShell } from '../src/components/app-shell'
import { db } from './setup'

const nav = vi.hoisted(() => ({ path: '/media', view: 'scene' }))
vi.mock('next/navigation', () => ({
  usePathname: () => nav.path,
  useSearchParams: () => new URLSearchParams(nav.view ? `view=${nav.view}` : ''),
}))
afterEach(cleanup)

const add = (values: string) => db.prepare(`INSERT INTO media_assets(filename,path,kind,status,screen_state,subject,deleted_at,set_aside_at)
  VALUES ${values}`).run()

it('counts photos the way the media tabs do', () => {
  add(`('a','/s/a','image','inbox','passed','scene',NULL,NULL), ('b','/s/b','image','reserved','pending','scene',NULL,NULL),
    ('c','/s/c','image','inbox','passed','person',NULL,NULL), ('d','/s/d','image','inbox','blocked','person',NULL,NULL),
    ('e','/s/e','image','inbox','passed','scene',NULL,'2026-10-01T00:00:00Z'), ('f','/s/f','image','inbox','passed','scene','2026-10-01T00:00:00Z',NULL),
    ('g','/s/g','image','used','passed','scene',NULL,NULL), ('h','/s/h','image','inbox','passed',NULL,NULL,NULL)`)
  // 전체는 보관한 사진(e)까지 센다. 게시에 쓴 사진(g)과 삭제한 사진(f)은 빼고, 미분류(h)는 전체에만 들어간다
  expect(mediaNavCounts()).toEqual({ total: 6, scene: 2, person: 1, blocked: 1, aside: 1, archived: 1 })
})

it('shows the counts next to 미디어 and each media tab in the sidebar', () => {
  render(<AppShell pendingCount={{ posts: 3, replies: 0 }} mediaCounts={{ total: 167, scene: 146, person: 21, blocked: 0, aside: 1, archived: 118 }} headerStatus={null}>x</AppShell>)
  const menu = within(screen.getAllByRole('navigation', { name: '주요 메뉴' })[0])
  expect(menu.getByRole('link', { name: '미디어167' })).toBeDefined()
  expect(menu.getByRole('link', { name: '인물 없음146' }).getAttribute('aria-current')).toBe('page')
  expect(menu.getByRole('link', { name: '인물21' })).toBeDefined()
  expect(menu.getByRole('link', { name: '격리0' })).toBeDefined()
  expect(menu.getByRole('link', { name: '삭제함118' })).toBeDefined()
  // 승인 대기 배지는 그대로다
  expect(menu.getByRole('link', { name: '메시지 승인 큐3' })).toBeDefined()
})
