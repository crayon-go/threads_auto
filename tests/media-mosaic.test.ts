import { createHash } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

const mock = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  screen: vi.fn(),
}))
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' })

vi.mock('node:fs/promises', () => {
  const fsMock = {
    constants: { COPYFILE_EXCL: 1 },
    readFile: async (p: string) => { const b = mock.files.get(p); if (!b) throw enoent(); return Buffer.from(b) },
    writeFile: async (p: string, b: Buffer, o?: { flag?: string }) => {
      if (o?.flag === 'wx' && mock.files.has(p)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
      mock.files.set(p, Buffer.from(b))
    },
    copyFile: async (from: string, to: string) => {
      if (mock.files.has(to)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
      const b = mock.files.get(from); if (!b) throw enoent(); mock.files.set(to, Buffer.from(b))
    },
    rename: async (from: string, to: string) => { const b = mock.files.get(from); if (!b) throw enoent(); mock.files.delete(from); mock.files.set(to, b) },
    unlink: async (p: string) => { if (!mock.files.delete(p)) throw enoent() },
    mkdir: async () => undefined,
    readdir: async (dir: string) => [...mock.files.keys()].filter((p) => path.dirname(p) === dir).map((p) => path.basename(p)),
    stat: async (p: string) => { const b = mock.files.get(p); if (!b) throw enoent(); return { size: b.length, isFile: () => true } },
  }
  return { default: fsMock, ...fsMock }
})
vi.mock('@/lib/media/file-hash', () => ({
  fileDigest: async (p: string) => { const b = mock.files.get(p); if (!b) throw enoent(); return sha(b) },
}))
vi.mock('@/lib/media/image-prep', () => ({
  checkImage: () => null,
  readImageInfo: async () => ({ width: 120, height: 80, format: 'png', bytes: 100 }),
}))
vi.mock('@/lib/media/paths', async () => import('../src/lib/media/paths'))
vi.mock('@/lib/media/spec', async () => import('../src/lib/media/spec'))
vi.mock('@/lib/services/media-variants', () => ({
  recoverStuckVariations: vi.fn(() => 0), variationPath: vi.fn(async () => null), ensureVariation: vi.fn(), MAX_VARIATION_ATTEMPTS: 2,
}))
vi.mock('@/lib/services/media-integrity', () => ({ captureAssetSnapshot: vi.fn() }))
vi.mock('@/lib/services/media-manager', async () => import('../src/lib/services/media-manager'))
vi.mock('@/lib/services/media-screener', () => ({ USABLE_SCREEN_SQL: "screen_state IN ('passed','skipped')", screenAsset: mock.screen }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const { normalizeRects, renderMosaic, mosaicAsset, removeMosaicBackups } = await import('../src/lib/services/media-mosaic')
const { INBOX_DIR, MOSAIC_BACKUP_DIR } = await import('../src/lib/media/paths')

/** 가로 줄무늬 — 모자이크되면 칸 안이 한 색으로 뭉개진다 */
async function stripes(width = 120, height = 80): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = x % 2 === 0 ? 0 : 255
    raw.set([v, v, v], (y * width + x) * 3)
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

async function pixels(png: Buffer) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true })
  return { at: (x: number, y: number) => data[(y * info.width + x) * info.channels], info }
}

describe('mosaic rendering', () => {
  it('turns only the chosen box into flat blocks and keeps the rest and the size', async () => {
    const out = await renderMosaic(await stripes(), [{ x: 0, y: 0, w: 0.5, h: 0.5 }])
    expect(out.format).toBe('png')
    const { at, info } = await pixels(out.bytes)
    expect([info.width, info.height]).toEqual([120, 80])
    // 상자 안: 칸 하나(6px) 안의 이웃 픽셀이 같은 값
    expect(at(0, 0)).toBe(at(1, 0))
    expect(at(2, 3)).toBe(at(3, 3))
    // 상자 밖: 줄무늬 그대로
    expect(at(100, 70)).not.toBe(at(101, 70))
  })

  it('rejects boxes that would silently leave the name visible', () => {
    expect(normalizeRects([])).toMatch(/하나 이상/)
    expect(normalizeRects([{ x: 0.1, y: 0.1, w: Number.NaN, h: 0.1 }])).toMatch(/좌표/)
    expect(normalizeRects([{ x: 0.1, y: 0.1, w: 0.0001, h: 0.1 }])).toMatch(/작습니다/)
    expect(normalizeRects([{ x: -0.2, y: 0.9, w: 0.5, h: 0.5 }])).toEqual([{ x: 0, y: 0.9, w: 0.3, h: expect.closeTo(0.1, 6) }])
  })
})

describe('mosaicAsset', () => {
  const file = path.join(INBOX_DIR, 'person.png')
  let id: number
  beforeEach(async () => {
    mock.files.clear()
    const bytes = await stripes()
    mock.files.set(file, bytes)
    id = Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,bytes,status,screen_state,screen_reason,screen_flags,source_sha256,subject)
      VALUES ('person.png',?,'image',?,'inbox','blocked','명찰에 다른 이름','["name"]',?,'person')`).run(file, bytes.length, sha(bytes)).lastInsertRowid)
    mock.screen.mockResolvedValue({ assetId: id, filename: 'person.png', state: 'passed', reason: null, flags: [] })
  })

  it('rewrites the original, keeps a backup, and screens it again right away', async () => {
    const before = mock.files.get(file)!
    const r = await mosaicAsset(id, [{ x: 0.1, y: 0.1, w: 0.3, h: 0.3 }])
    expect(r).toEqual({ ok: true, message: '모자이크하고 다시 검사해 통과했습니다.' })
    const after = mock.files.get(file)!
    expect(sha(after)).not.toBe(sha(before))
    const row = db.prepare('SELECT source_sha256, screen_state, variation_token FROM media_assets WHERE id=?').get(id)
    // 해시를 새 파일로 적고 검사 대기로 돌린 뒤(검사는 목업) 잠금을 풀었다
    expect(row).toEqual({ source_sha256: sha(after), screen_state: 'pending', variation_token: null })
    expect(mock.screen).toHaveBeenCalledOnce()
    const backups = [...mock.files.keys()].filter((p) => path.dirname(p) === MOSAIC_BACKUP_DIR)
    expect(backups).toHaveLength(1)
    expect(sha(mock.files.get(backups[0])!)).toBe(sha(before))
    // 임시 파일이 남지 않는다
    expect([...mock.files.keys()].some((p) => p.endsWith('.tmp'))).toBe(false)
    await removeMosaicBackups(id)
    expect([...mock.files.keys()].some((p) => path.dirname(p) === MOSAIC_BACKUP_DIR)).toBe(false)
  })

  it('leaves photos attached to a post or being varied alone', async () => {
    db.prepare("UPDATE media_assets SET variation_token='busy' WHERE id=?").run(id)
    expect((await mosaicAsset(id, [{ x: 0, y: 0, w: 0.5, h: 0.5 }])).ok).toBe(false)
    db.prepare("UPDATE media_assets SET variation_token=NULL, status='reserved' WHERE id=?").run(id)
    expect((await mosaicAsset(id, [{ x: 0, y: 0, w: 0.5, h: 0.5 }])).ok).toBe(false)
    expect(mock.screen).not.toHaveBeenCalled()
  })

  it('refuses when the file on disk is not the one that was screened', async () => {
    mock.files.set(file, Buffer.from('changed'))
    const r = await mosaicAsset(id, [{ x: 0, y: 0, w: 0.5, h: 0.5 }])
    expect(r.ok).toBe(false)
    expect(mock.files.get(file)!.toString()).toBe('changed')
    expect(db.prepare('SELECT variation_token FROM media_assets WHERE id=?').get(id)).toEqual({ variation_token: null })
  })
})
