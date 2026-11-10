import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  screen: vi.fn(async () => ({})),
}))
vi.mock('@/lib/services/media-manager', () => ({ ensureVariation: mocks.ensure, MAX_VARIATION_ATTEMPTS: 3, variationPath: vi.fn() }))
vi.mock('@/lib/services/media-screener', () => ({ USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')", screenAsset: mocks.screen }))
vi.mock('@/lib/services/media-bindings', () => ({ bindActiveVariantToPendingPosts: vi.fn() }))
vi.mock('@/lib/services/media-variants', () => ({ recoverStuckVariations: vi.fn() }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const queue = await import('../src/lib/services/variation-queue')
const { loadResume } = await import('@/lib/services/resume-state')

function asset(over: Record<string, unknown> = {}) {
  const fields = { filename: 'a.jpg', path: `/synthetic/${Math.random()}.jpg`, kind: 'image', status: 'inbox', screen_state: 'passed', ...over }
  const keys = Object.keys(fields)
  return Number(db.prepare(`INSERT INTO media_assets(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(fields)).lastInsertRowid)
}
/** 서버가 꺼졌다 — 메모리의 대기열이 사라진다 */
const restart = () => { globalThis.__threadsAutoVariationQueue = undefined }

beforeEach(() => {
  restart()
  mocks.ensure.mockReset().mockImplementation(() => new Promise(() => {})) // 끝나지 않는 변형 (꺼지기 전)
  mocks.screen.mockClear()
})

describe('picking up after a restart', () => {
  it('writes the photo variation queue down and puts it back when the server starts again', async () => {
    const a = asset()
    const b = asset()
    queue.enqueueVariation(a, { force: true })
    queue.enqueueVariation(b, { fix: { aiLook: '글자가 뭉개짐' } })
    expect(loadResume<{ assetId: number }[]>('variation-queue')?.map((j) => j.assetId)).toEqual([a, b])
    restart()
    expect(queue.isVariationQueued(a)).toBe(false)
    expect(await queue.restoreVariationQueue()).toMatchObject({ requeued: 2 })
    expect([queue.isVariationQueued(a), queue.isVariationQueued(b)]).toEqual([true, true])
  })

  it('re-screens a remade AI-look photo instead of remaking it a second time', async () => {
    const remade = asset({ ai_look_state: 'retrying', ai_look_reason: '글자가 뭉개짐', ai_look_retried_at: '2026-01-15T10:00:00Z' })
    const v = Number(db.prepare("INSERT INTO media_variants(asset_id,source_sha256,sha256,path,created_at) VALUES (?,'s','h','/synthetic/v.jpg','2026-01-15T10:05:00Z')").run(remade).lastInsertRowid)
    db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(v, remade)
    const notYet = asset({ ai_look_state: 'retrying', ai_look_reason: '손 모양', ai_look_retried_at: '2026-01-15T10:00:00Z' })
    expect(await queue.restoreVariationQueue()).toEqual({ requeued: 1, rescreened: 1 })
    expect(mocks.screen).toHaveBeenCalledOnce()
    expect(queue.isVariationQueued(remade)).toBe(false)
    expect(queue.isVariationQueued(notYet)).toBe(true)
  })
})
