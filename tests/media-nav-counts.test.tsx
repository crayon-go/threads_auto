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

it('counts photos the way the 사진 page does — not deleted, not person, not coupang (2026-12-13)', () => {
  add(`('a','/s/a','image','inbox','skipped','scene',NULL,NULL), ('b','/s/b','image','reserved','skipped','scene',NULL,NULL),
    ('c','/s/c','image','used','passed','person',NULL,NULL), ('f','/s/f','image','inbox','passed','scene','2026-10-01T00:00:00Z',NULL),
    ('g','/s/g','image','used','passed','scene',NULL,NULL), ('h','/s/h','image','inbox','passed',NULL,NULL,NULL)`)
  db.prepare("INSERT INTO media_assets(filename,path,kind,status,category) VALUES ('k','/s/k','image','used','coupang')").run()
  // 게시에 쓴 사진(g)도 사진 화면에 있으니 센다. 삭제한 것(f)·인물(c)·쿠팡 상품 사진(k)은 뺀다
  expect(mediaNavCounts()).toEqual({ total: 4 })
})

it('shows one 사진 menu with its count and no sub menus in the sidebar', () => {
  render(<AppShell pendingCount={{ posts: 3, replies: 0 }} mediaCounts={{ total: 167 }} headerStatus={null}>x</AppShell>)
  const menu = within(screen.getAllByRole('navigation', { name: '주요 메뉴' })[0])
  expect(menu.getByRole('link', { name: '사진167' })).toBeDefined()
  for (const gone of [/인물/, /격리/, /삭제함/, /보관/]) expect(menu.queryByRole('link', { name: gone })).toBeNull()
  // 승인 대기 배지는 그대로다
  expect(menu.getByRole('link', { name: '승인 큐3' })).toBeDefined()
})
