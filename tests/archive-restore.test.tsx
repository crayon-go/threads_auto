import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArchivedMedia, type ArchivedAssetView } from '../src/app/media/archived-media'

const mock = vi.hoisted(() => ({
  restore: vi.fn(), stateIndex: 0,
  result: null as { ok: boolean; message: string } | null,
}))
vi.mock('../src/app/media/actions', () => ({ restoreAssetAction: mock.restore, purgeArchivedAction: mock.restore }))
// Seed parent feedback for SSR without dispatching a server action or simulating effects.
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useState: (initial: unknown) => react.useState(mock.stateIndex++ === 0 ? mock.result : initial) }
})

const unused: ArchivedAssetView = {
  id: 1, filename: 'unused.png', kind: 'image', used: false, setAside: false, when: 'yesterday',
  previewUrl: '/synthetic/preview', fullUrl: '/synthetic/full',
}

beforeEach(() => { mock.result = null; mock.stateIndex = 0 })
afterEach(() => { expect(mock.restore).not.toHaveBeenCalled() })

describe('archived media SSR', () => {
  it('renders exact used flags, explicit restore controls and uncropped previews without invoking actions', () => {
    const html = renderToStaticMarkup(<ArchivedMedia total={2} assets={[unused, { ...unused, id: 2, filename: 'used.png', used: true }]} />)
    expect(html.match(/>미사용</g)).toHaveLength(1)
    expect(html.match(/>사용 완료</g)).toHaveLength(1)
    expect(html.match(/목록에 복원/g)).toHaveLength(2)
    expect(html).toContain('복원해도 글을 자동으로 승인하거나 게시하지 않습니다.')
    expect(html.match(/삭제함 비우기/g)).toHaveLength(1)
    expect(html).not.toContain('완전 삭제')
    expect(html).toContain('href="/synthetic/full"')
    expect(html).toContain('src="/synthetic/preview"')
    expect(html).toContain('object-contain')
    expect(html).not.toContain('object-cover')
  })

  it('marks a photo that was set aside before deletion', () => {
    const html = renderToStaticMarkup(<ArchivedMedia total={1} assets={[{ ...unused, setAside: true }]} />)
    expect(html).toContain('>보관했던 사진<')
    expect(html).not.toContain('>미사용<')
  })

  it('renders unavailable-image and video fallbacks without inventing previews', () => {
    const html = renderToStaticMarkup(<ArchivedMedia total={2} assets={[
      { ...unused, previewUrl: null, fullUrl: null },
      { ...unused, id: 2, filename: 'video.mp4', kind: 'video' },
    ]} />)
    expect(html).toContain('미리보기 없음')
    expect(html).toContain('삭제한 영상')
    expect(html).toContain('aria-label="video.mp4 영상 보기"')
    expect(html).toContain('href="/synthetic/full"')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<video')
  })

  it.each([true, false])('keeps parent feedback (ok: %s) visible after the last archived card disappears', (ok) => {
    mock.result = { ok, message: ok ? 'Synthetic restored feedback' : 'Synthetic failed feedback' }
    const html = renderToStaticMarkup(<ArchivedMedia total={0} assets={[]} />)
    expect(html).toContain(mock.result.message)
    expect(html).toContain('삭제함이 비어 있습니다.')
    expect(html.indexOf(mock.result.message)).toBeLessThan(html.indexOf('삭제함이 비어 있습니다.'))
    expect(html).not.toContain('<li')
    expect(html).not.toContain('목록에 복원')
    expect(html).not.toContain('삭제함 비우기')
  })
})
