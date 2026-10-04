// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react/pure'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ThreadBulkToggle, ThreadGroup } from '../src/app/replies/thread-group'

const KEY = 'threads-auto-comment-groups'

function view(opts: { narrowed?: boolean } = {}) {
  return render(<>
    <ThreadBulkToggle />
    <ThreadGroup id="1" defaultOpen narrowed={opts.narrowed ?? false} label="글 1" summary={<span>머리 1 <a href="#x">링크</a><button type="button">버튼</button></span>}><p>본문 1</p></ThreadGroup>
    <ThreadGroup id="2" defaultOpen={false} narrowed={opts.narrowed ?? false} label="글 2" summary={<span>머리 2</span>}><p>본문 2</p></ThreadGroup>
  </>)
}
const isOpen = (label: string) => (screen.getByLabelText(label) as HTMLDetailsElement).open

beforeEach(() => localStorage.clear())
afterEach(() => cleanup())

it('remembers what the person folded across renders', async () => {
  view()
  expect([isOpen('글 1'), isOpen('글 2')]).toEqual([true, false])
  fireEvent.click(screen.getByText('머리 1'))
  fireEvent.click(screen.getByText('머리 2'))
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ 1: false, 2: true })
  cleanup()
  await act(async () => { view() })
  expect([isOpen('글 1'), isOpen('글 2')]).toEqual([false, true])
})

it('leaves links and buttons in the header alone', () => {
  view()
  fireEvent.click(screen.getByText('링크'))
  fireEvent.click(screen.getByText('버튼'))
  expect(isOpen('글 1')).toBe(true)
  expect(localStorage.getItem(KEY)).toBeNull()
})

it('folds and unfolds every group at once', () => {
  view()
  fireEvent.click(screen.getByText('모두 접기'))
  expect([isOpen('글 1'), isOpen('글 2')]).toEqual([false, false])
  fireEvent.click(screen.getByText('모두 펼치기'))
  expect([isOpen('글 1'), isOpen('글 2')]).toEqual([true, true])
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ 1: true, 2: true })
})

it('keeps every group open while filtering and does not overwrite the memory', async () => {
  localStorage.setItem(KEY, JSON.stringify({ 1: false, 2: false }))
  await act(async () => { view({ narrowed: true }) })
  expect([isOpen('글 1'), isOpen('글 2')]).toEqual([true, true])
  fireEvent.click(screen.getByText('모두 접기'))
  fireEvent.click(screen.getByText('머리 1'))
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ 1: false, 2: false })
})

it('ignores a corrupt memory', async () => {
  localStorage.setItem(KEY, '[1,2')
  await act(async () => { view() })
  expect([isOpen('글 1'), isOpen('글 2')]).toEqual([true, false])
})
