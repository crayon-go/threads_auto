import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fitText, generateNewPost, regeneratePost } from '../src/lib/services/content-generator'
import { approvePost, createDraft, updateDraft } from '@/lib/services/composer'
import { publishPost } from '@/lib/services/publisher'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { contentFingerprint } from '@/lib/services/post-safety'
import { captureAssetSnapshot, verifyMediaSnapshot } from '@/lib/services/media-integrity'
import { setSetting } from '@/lib/settings'
import type { MediaAssetRow } from '@/lib/services/media-manager'
import { api, db } from './setup'

const fake = vi.hoisted(() => ({
  configured: vi.fn(() => true),
  ai: vi.fn<(...args: unknown[]) => Promise<{ point: string; text: string; topic_tag: string; alt_texts: string[]; needs_review?: boolean; review_reason?: string }>>(),
  reserve: vi.fn<(id: number, count: number, kind: string) => Promise<MediaAssetRow[]>>(),
}))

vi.mock('@/lib/clients/claude', () => ({
  ClaudeNotConfiguredError: class extends Error {},
  isClaudeConfigured: fake.configured,
  generateStructured: fake.ai,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/services/media-manager', () => ({
  reserveAssets: fake.reserve,
  listUsableAssets: () => [],
  markUsed: vi.fn(),
  releaseAssets: () => { throw new Error('Unexpected post-wide media release') },
}))
vi.mock('@/lib/services/media-integrity', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/services/media-integrity')>()
  return { ...real, captureAssetSnapshot: vi.fn(real.captureAssetSnapshot), verifyMediaSnapshot: vi.fn(real.verifyMediaSnapshot) }
})
// Keep real identity checks; only synthetic paths, digests and image decoding replace IO.
vi.mock('../src/lib/media/file-hash', () => ({ fileDigest: async (path: string) => {
  expect(path.startsWith('/synthetic/')).toBe(true)
  return (path.includes('/generated/') ? 'b' : 'a').repeat(64)
} }))
vi.mock('../src/lib/media/paths', () => ({ isInsideMedia: (path: string) => path.startsWith('/synthetic/') }))
vi.mock('../src/lib/media/image-prep', () => ({
  checkImage: () => null,
  readImageInfoWithDigest: async () => ({
    info: { width: 1080, height: 1080, format: 'jpeg', bytes: 100 }, sha256: 'b'.repeat(64),
  }),
}))
vi.mock('node:fs/promises', () => ({ default: {
  realpath: async (path: string) => {
    expect(path.startsWith('/synthetic/')).toBe(true)
    return path
  },
  stat: async (path: string) => {
    if (!path.startsWith('/synthetic/')) throw new Error('Unexpected filesystem path')
    return { isFile: () => true, size: 100 }
  },
} }))
vi.mock('sharp', () => ({ default: () => {
  const image = {
    rotate: () => image, resize: () => image, jpeg: () => image,
    toBuffer: async () => Buffer.from('synthetic image'),
  }
  return image
} }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const generated = { point: 'New point', text: 'NEW', topic_tag: 'test', alt_texts: ['NEW ALT', 'SECOND ALT'], needs_review: false, review_reason: '' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function draft(text = 'OLD', status: 'draft' | 'pending' | 'approved' = 'pending') {
  const result = createDraft({ text }, { forceStatus: status, allowEmpty: !text })
  if (!result.ok) throw new Error(result.error)
  return result.id
}

function asset(name: string, owner: number | null = null) {
  const assetId = Number(db.prepare(`INSERT INTO media_assets
    (filename, path, kind, status, used_by_post_id, screen_state, source_sha256)
    VALUES (?, ?, 'image', ?, ?, 'passed', ?)`)
    .run(name, `/synthetic/${name}`, owner === null ? 'inbox' : 'reserved', owner, 'a'.repeat(64)).lastInsertRowid)
  const variantId = Number(db.prepare(`INSERT INTO media_variants (asset_id, source_sha256, sha256, path)
    VALUES (?, ?, ?, ?)`).run(assetId, 'a'.repeat(64), 'b'.repeat(64), `/synthetic/generated/${name}`).lastInsertRowid)
  db.prepare('UPDATE media_assets SET active_variant_id=? WHERE id=?').run(variantId, assetId)
  return { assetId, variantId }
}

function image(id: number, position = 0) {
  const name = `${id}-${position}.jpg`
  const { assetId, variantId } = asset(name, id)
  db.prepare("UPDATE posts SET media_type='IMAGE' WHERE id=?").run(id)
  db.prepare(`INSERT INTO post_media
    (post_id, kind, local_path, generated_path, alt_text, position, asset_id, variant_id, source_sha256, media_sha256)
    VALUES (?, 'image', ?, ?, 'OLD ALT', ?, ?, ?, ?, ?)`)
    .run(id, `/synthetic/${name}`, `/synthetic/generated/${name}`, position, assetId, variantId, 'a'.repeat(64), 'b'.repeat(64))
}

beforeEach(() => {
  fake.configured.mockReturnValue(true)
  fake.ai.mockReset().mockResolvedValue(generated)
  fake.reserve.mockReset().mockImplementation(async (id, count, kind) => {
    expect(getPost(id)?.generation_token).toEqual(expect.any(String))
    const rows = db.prepare("SELECT * FROM media_assets WHERE status='inbox' AND kind=? LIMIT ?")
      .all(kind, count) as MediaAssetRow[]
    for (const row of rows) {
      db.prepare("UPDATE media_assets SET status='reserved', used_by_post_id=? WHERE id=?").run(id, row.id)
    }
    return rows
  })
})

describe('generation ownership', () => {
  it('keeps flagged or unchecked AI output pending even when auto publication is enabled', async () => {
    setSetting('auto_publish', true)
    fake.ai.mockResolvedValueOnce({ ...generated, needs_review: true, review_reason: '촬영 시점 확인 필요' })
    const first = await generateNewPost({ media: 'none' })
    if (!first.ok) throw new Error(first.error)
    expect(getPost(first.postId)).toMatchObject({ status: 'pending', error: expect.stringContaining('촬영 시점 확인 필요') })
    fake.ai.mockResolvedValueOnce({ point: 'Unchecked', text: '검토 결과 없는 다른 초안', topic_tag: 'test', alt_texts: [] })
    const unchecked = await generateNewPost({ media: 'none' })
    if (!unchecked.ok) throw new Error(unchecked.error)
    expect(getPost(unchecked.postId)?.status).toBe('pending')
  })

  it('passes scheduled KST context and reserves automatic approval for checked, distinct output', async () => {
    setSetting('auto_publish', true)
    const result = await generateNewPost({ media: 'none', scheduledAt: '2026-01-16T01:00:00Z' })
    if (!result.ok) throw new Error(result.error)
    expect(fake.ai.mock.calls[0]?.[0]).toContain('2026-01-16 10:00')
    expect(getPost(result.postId)).toMatchObject({ status: 'approved', error: null })
  })

  it('keeps the final period when shortening a Korean sentence', () => {
    const first = `${'가'.repeat(280)} 생각이 달라졌다.`
    expect(fitText(`${first}${'나'.repeat(300)}`)).toEqual({ text: first, trimmed: true })
  })
  it('claims a slot synchronously, skips duplicate workers, and applies only one result', async () => {
    const id = draft('', 'draft')
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const first = generateNewPost({ slotPostId: id })
    const token = getPost(id)?.generation_token
    expect(token).toEqual(expect.any(String))
    expect(await generateNewPost({ slotPostId: id })).toMatchObject({ ok: false, skipped: true })
    expect(await regeneratePost(id)).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)?.generation_token).toBe(token)
    ai.resolve(generated)
    expect(await first).toMatchObject({ ok: true })
    expect(fake.ai).toHaveBeenCalledTimes(1)
    expect(getPost(id)).toMatchObject({ text: 'NEW', status: 'pending', generation_token: null })
  })

  it('claims a temporary draft before awaiting AI and keeps mocked output pending', async () => {
    setSetting('auto_publish', true)
    fake.configured.mockReturnValue(false)
    const pending = generateNewPost({ forceStatus: 'approved' })
    expect(db.prepare('SELECT generation_token FROM posts').get()).toEqual({ generation_token: expect.any(String) })
    const result = await pending
    expect(result).toMatchObject({ ok: true, mocked: true })
    if (!result.ok) throw new Error(result.error)
    expect(getPost(result.postId)).toMatchObject({ status: 'pending', generated_by: 'mock', generation_token: null })
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it.each(['approval', 'editing', 'publishing'])('refuses %s while generation is pending', async (mutation) => {
    const id = draft('OLD', 'approved')
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const operation = regeneratePost(id)
    expect(getPost(id)?.status).toBe('pending')
    try {
      if (mutation === 'approval') expect(approvePost(id)).toMatchObject({ ok: false })
      if (mutation === 'editing') expect(updateDraft(id, { text: 'MANUAL' })).toMatchObject({ ok: false })
      if (mutation === 'publishing') expect(await publishPost(id)).toMatchObject({ ok: false })
      expect(api.createContainer).not.toHaveBeenCalled()
      expect(api.publishContainer).not.toHaveBeenCalled()
    } finally {
      ai.resolve(generated)
      await operation
    }
  })

  it('discards new attachments if ownership changes during final snapshot verification', async () => {
    const id = draft('', 'draft')
    const { assetId } = asset('old.jpg')
    const verified = deferred<void>()
    vi.mocked(verifyMediaSnapshot).mockReturnValueOnce(verified.promise)
    const operation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(captureAssetSnapshot).toHaveBeenCalledExactlyOnceWith(assetId)
    expect(verifyMediaSnapshot).toHaveBeenCalledTimes(1)
    db.prepare(`UPDATE posts SET generation_token='new-worker', content_revision=content_revision+1,
      text='NEWER' WHERE id=?`).run(id)
    image(id)
    const before = getPostMedia(id)
    verified.resolve()
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toMatchObject({ text: 'NEWER', generation_token: 'new-worker' })
    expect(getPostMedia(id)).toEqual(before)
  })

  it.each(['rejected', 'published', 'publishing', 'approved'] as const)(
    'does not resurrect a slot changed to %s during AI', async (status) => {
      const id = draft('', 'draft')
      const ai = deferred<typeof generated>()
      fake.ai.mockReturnValueOnce(ai.promise)
      const operation = generateNewPost({ slotPostId: id })
      db.prepare('UPDATE posts SET status=? WHERE id=?').run(status, id)
      ai.resolve(generated)
      expect(await operation).toMatchObject({ ok: false, skipped: true })
      expect(getPost(id)).toMatchObject({ text: '', status })
      expect(getPostMedia(id)).toEqual([])
    },
  )

  it.each(['local', 'unknown'])('leaves a newer worker lock, content, attachments, and reservations untouched on old %s failure', async (outcome) => {
    const id = draft('', 'draft')
    asset('old.jpg')
    const ai = deferred<typeof generated>()
    fake.ai.mockReturnValueOnce(ai.promise)
    const operation = generateNewPost({ slotPostId: id, media: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.ai).toHaveBeenCalledTimes(1)
    db.prepare(`UPDATE posts SET generation_token='new-worker', content_revision=content_revision+1,
      text='NEWER' WHERE id=?`).run(id)
    image(id)
    const attachments = getPostMedia(id)
    ai.reject(Object.assign(new Error('Old worker failed'), { outcome }))
    expect(await operation).toMatchObject({ ok: false, skipped: true })
    expect(getPost(id)).toMatchObject({ text: 'NEWER', generation_token: 'new-worker' })
    expect(getPostMedia(id)).toEqual(attachments)
    expect(db.prepare('SELECT status FROM media_assets').all()).toEqual([{ status: 'reserved' }, { status: 'reserved' }])
  })

  it('refuses direct generation of a slot with attachments without changing any data', async () => {
    const id = draft('', 'draft')
    image(id)
    asset('new.jpg')
    const post = getPost(id)
    const attachments = getPostMedia(id)
    const assets = db.prepare('SELECT * FROM media_assets').all()
    const variants = db.prepare('SELECT * FROM media_variants').all()
    expect(await generateNewPost({ slotPostId: id, media: 1 })).toMatchObject({
      ok: false, skipped: true, error: expect.stringContaining('이미 첨부가 있는'),
    })
    expect(getPost(id)).toEqual(post)
    expect(getPostMedia(id)).toEqual(attachments)
    expect(db.prepare('SELECT * FROM media_assets').all()).toEqual(assets)
    expect(db.prepare('SELECT * FROM media_variants').all()).toEqual(variants)
    expect(fake.reserve).not.toHaveBeenCalled()
    expect(fake.ai).not.toHaveBeenCalled()
  })

  it.each([false, true])('rolls back attachments and releases only owned assets on failure (slot=%s)', async (slot) => {
    const id = slot ? draft('', 'draft') : undefined
    const other = draft()
    image(other)
    const otherPost = getPost(other)
    const otherMedia = getPostMedia(other)
    const otherAsset = db.prepare('SELECT * FROM media_assets WHERE used_by_post_id=?').get(other)
    asset('new.jpg')
    const attachments = id ? getPostMedia(id) : []
    db.exec(`CREATE TRIGGER fail_attachment BEFORE INSERT ON post_media
      BEGIN SELECT RAISE(ABORT, 'Synthetic attachment failure'); END;
      CREATE TRIGGER reject_locked_delete BEFORE DELETE ON posts WHEN OLD.generation_token IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'Cannot delete locked draft'); END`)
    expect(await generateNewPost({ slotPostId: id, media: 1 })).toMatchObject({
      ok: false, error: 'Synthetic attachment failure',
    })
    expect(db.prepare("SELECT status, used_by_post_id FROM media_assets WHERE filename='new.jpg'").get())
      .toEqual({ status: 'inbox', used_by_post_id: null })
    if (id) {
      expect(getPost(id)).toMatchObject({ text: '', status: 'draft', generation_token: null })
      expect(getPostMedia(id)).toEqual(attachments)
    } else {
      expect(db.prepare('SELECT id FROM posts').all()).toEqual([{ id: other }])
    }
    expect(getPost(other)).toEqual(otherPost)
    expect(getPostMedia(other)).toEqual(otherMedia)
    expect(db.prepare('SELECT * FROM media_assets WHERE used_by_post_id=?').get(other)).toEqual(otherAsset)
  })

  it.each([false, true])('retains held paid generation and releases only its unbound reservations (slot=%s)', async (slot) => {
    const id = slot ? draft('', 'draft') : undefined
    const other = draft()
    image(other)
    const otherPost = getPost(other)
    const otherMedia = getPostMedia(other)
    const otherAsset = db.prepare('SELECT * FROM media_assets WHERE used_by_post_id=?').get(other)
    const { assetId } = asset('held.jpg')
    fake.ai.mockRejectedValueOnce(Object.assign(new Error('Paid response lost'), { outcome: 'unknown' }))
    const result = await generateNewPost({ slotPostId: id, media: 1 })
    expect(result).toMatchObject({ ok: false, outcome: 'unknown', postId: id ?? expect.any(Number) })
    if (result.ok || result.postId === undefined) throw new Error('Expected retained failed generation')
    expect(getPost(result.postId)).toMatchObject({ status: 'pending', text: '', generation_token: null, generation_started_at: null })
    expect(getPostMedia(result.postId)).toEqual([])
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets WHERE id=?').get(assetId))
      .toEqual({ status: 'inbox', used_by_post_id: null })
    expect(getPost(other)).toEqual(otherPost)
    expect(getPostMedia(other)).toEqual(otherMedia)
    expect(db.prepare('SELECT * FROM media_assets WHERE used_by_post_id=?').get(other)).toEqual(otherAsset)
  })
})

describe('regeneration snapshots', () => {
  it('commits text and alt text together, drops approval and invalidates a safe old container', async () => {
    const id = draft('OLD', 'approved')
    image(id)
    const fingerprint = contentFingerprint(getPost(id)!, getPostMedia(id))
    db.prepare("UPDATE posts SET threads_container_id='old-container', container_fingerprint=? WHERE id=?").run(fingerprint, id)
    const operation = regeneratePost(id, { expectedRevision: 0 })
    expect(getPost(id)).toMatchObject({ text: 'OLD', status: 'pending', generation_token: expect.any(String) })
    expect(await operation).toMatchObject({ ok: true })
    expect(getPost(id)).toMatchObject({
      text: 'NEW', status: 'pending', generation_token: null, threads_container_id: null, container_fingerprint: null,
    })
    expect(getPostMedia(id)[0].alt_text).toBe('NEW ALT')
  })

  it('rolls back text and every alt update on an alt failure; approval stays revoked', async () => {
    const id = draft('OLD', 'approved')
    image(id)
    image(id, 1)
    db.prepare("UPDATE posts SET media_type='CAROUSEL' WHERE id=?").run(id)
    const before = getPostMedia(id)
    db.exec(`CREATE TRIGGER fail_alt BEFORE UPDATE OF alt_text ON post_media WHEN OLD.position=1
      BEGIN SELECT RAISE(ABORT, 'Synthetic alt failure'); END`)
    expect(await regeneratePost(id)).toMatchObject({ ok: false, error: 'Synthetic alt failure' })
    expect(getPost(id)).toMatchObject({ text: 'OLD', status: 'pending', generation_token: null })
    expect(getPostMedia(id)).toEqual(before)
  })

  it.each(['media', 'revision', 'token', 'status', 'uncertain'])(
    'discards late text and alt updates after %s changes', async (change) => {
      const id = draft()
      image(id)
      const ai = deferred<typeof generated>()
      fake.ai.mockReturnValueOnce(ai.promise)
      const operation = regeneratePost(id)
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.ai).toHaveBeenCalledTimes(1)
      if (change === 'media') db.prepare("UPDATE post_media SET generated_path='/synthetic/new.jpg' WHERE post_id=?").run(id)
      if (change === 'revision') db.prepare("UPDATE posts SET content_revision=content_revision+1, text='MANUAL' WHERE id=?").run(id)
      if (change === 'token') db.prepare("UPDATE posts SET generation_token='new-worker' WHERE id=?").run(id)
      if (change === 'status') db.prepare("UPDATE posts SET status='rejected' WHERE id=?").run(id)
      if (change === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(id)
      const before = getPostMedia(id)
      ai.resolve(generated)
      expect(await operation).toMatchObject({ ok: false, skipped: true })
      expect(getPost(id)?.text).toBe(change === 'revision' ? 'MANUAL' : 'OLD')
      expect(getPostMedia(id)).toEqual(before)
      if (change === 'token') expect(getPost(id)?.generation_token).toBe('new-worker')
      if (change === 'status') expect(getPost(id)?.status).toBe('rejected')
    },
  )

  it('releases its lock on AI failure without restoring approval', async () => {
    const id = draft('OLD', 'approved')
    fake.ai.mockRejectedValueOnce(new Error('Synthetic AI failure'))
    expect(await regeneratePost(id)).toMatchObject({ ok: false, error: 'Synthetic AI failure' })
    expect(getPost(id)).toMatchObject({ text: 'OLD', status: 'pending', generation_token: null, generation_started_at: null })
  })

  it('holds invalid paid regeneration and releases only newly acquired reservations', async () => {
    const id = draft('OLD', 'approved')
    image(id)
    image(id, 1)
    db.prepare("UPDATE posts SET media_type='CAROUSEL' WHERE id=?").run(id)
    const attachments = getPostMedia(id)
    db.prepare("UPDATE media_assets SET status='inbox', used_by_post_id=NULL WHERE id=?").run(attachments[1].asset_id)
    fake.ai.mockRejectedValueOnce(Object.assign(new Error('Invalid paid output'), { outcome: 'invalid_output' }))
    expect(await regeneratePost(id)).toMatchObject({ ok: false, postId: id, outcome: 'invalid_output' })
    expect(getPost(id)).toMatchObject({ text: 'OLD', status: 'pending', generation_token: null, generation_started_at: null })
    expect(getPostMedia(id)).toEqual(attachments)
    expect(db.prepare('SELECT status, used_by_post_id FROM media_assets ORDER BY id').all()).toEqual([
      { status: 'reserved', used_by_post_id: id }, { status: 'inbox', used_by_post_id: null },
    ])
  })

  it.each(['revision', 'legacy-container', 'uncertain', 'reply', 'self_thread'])(
    'rejects %s before starting AI', async (reason) => {
      const id = draft()
      if (reason === 'legacy-container') db.prepare("UPDATE posts SET threads_container_id='legacy' WHERE id=?").run(id)
      if (reason === 'uncertain') db.prepare('UPDATE posts SET publication_uncertain=1 WHERE id=?').run(id)
      if (reason === 'reply' || reason === 'self_thread') db.prepare('UPDATE posts SET type=? WHERE id=?').run(reason, id)
      expect(await regeneratePost(id, { expectedRevision: reason === 'revision' ? 99 : 0 })).toMatchObject({ ok: false })
      expect(fake.ai).not.toHaveBeenCalled()
      expect(getPost(id)?.generation_token).toBeNull()
    },
  )
})

it('never lets a middle dot through, the way people do not type one on social media', () => {
  expect(fitText('감정노동이랑 허리·목 피로가 쌓인 것도 있는데')).toEqual({ text: '감정노동이랑 허리, 목 피로가 쌓인 것도 있는데', trimmed: false })
  expect(fitText('요즘 하는 거\n· 아침 루틴\n· 동네 러닝 ㆍ 홈트')).toEqual({ text: '요즘 하는 거\n- 아침 루틴\n- 동네 러닝, 홈트', trimmed: false })
})

it('shows the next post the consolidated 쓰지 말 것 list, not every deleted post', async () => {
  const legacy = draft('Rejected with a reason')
  db.prepare("UPDATE posts SET status='rejected', reject_reason='too formal' WHERE id=?").run(legacy)
  db.prepare("INSERT INTO deletion_rules(rule,count,example) VALUES ('퇴사했는데 회사 이야기라서', 8, '회사 출근길 이야기'), ('너무 길다', 1, NULL)").run()
  const result = await generateNewPost({ media: 'none' })
  if (!result.ok) throw new Error(result.error)
  const prompt = fake.ai.mock.calls[0]?.[0] as string
  expect(prompt).toContain('## 쓰지 말 것')
  expect(prompt).toContain('1. 퇴사했는데 회사 이야기라서 (이 이유로 지운 글 8개)\n   예: 회사 출근길 이야기')
  expect(prompt).toContain('2. 너무 길다')
  // 예전 거절 글의 사유는 마이그레이션이 목록으로 옮긴다 — 글을 직접 읽지 않는다
  expect(prompt).not.toContain('too formal')
})

it('writes one topic in five styles with a single call, as a group of posts that share one story', async () => {
  const variants = ['담백한 한두 줄', '친구한테 수다', '새 스타일: 일기장', '장면 묘사', '질문으로 끝맺기'].map((name, i) => ({
    style_name: name, style_description: `desc ${i}`, text: `같은 이야기, 스타일 ${i + 1}`,
  }))
  fake.ai.mockResolvedValueOnce({ point: 'One story', topic_tag: 'test', alt_texts: [], needs_review: false, review_reason: '', variants } as never)
  const result = await generateNewPost({ media: 'none', styleVariants: 5, forceStatus: 'pending' })
  if (!result.ok) throw new Error(result.error)
  expect(fake.ai).toHaveBeenCalledTimes(1)
  const prompt = fake.ai.mock.calls[0]?.[0] as string
  expect(prompt).toContain('## 스타일 5개로 쓰기')
  expect(prompt).toContain('## 스타일 사전')
  const rows = db.prepare(`SELECT p.id, p.text, p.status, p.point, s.name, s.source FROM posts p JOIN writing_styles s ON s.id=p.style_id
    WHERE p.topic_group=? ORDER BY p.id`).all(result.postId) as { id: number; text: string; status: string; point: string; name: string; source: string }[]
  expect(rows.map((r) => r.text)).toEqual(variants.map((v) => v.text))
  expect(rows.every((r) => r.status === 'pending' && r.point === 'One story')).toBe(true)
  expect(rows[0].id).toBe(result.postId)
  // 사전에 없던 스타일은 AI 가 만든 것으로 더해진다
  expect(rows.find((r) => r.name === '새 스타일: 일기장')?.source).toBe('ai')
  expect(rows.find((r) => r.name === '담백한 한두 줄')?.source).toBe('seed')
})

it('lets everyday stories be made up, keeps them vague, and steers away from discarded and over-used topics', async () => {
  for (const t of ['예전 승무원 시절 유니폼 사진', '퇴사하고 처음 맞은 월요일']) {
    const id = draft(t)
    db.prepare("UPDATE posts SET generated_by='ai' WHERE id=?").run(id)
  }
  db.prepare("INSERT INTO discarded_topics(point) VALUES ('점프싯 이야기'), ('기내 화장실 옛날 사진')").run()
  const result = await generateNewPost({ media: 'none', topic: '주말 산책' })
  if (!result.ok) throw new Error(result.error)
  const [prompt, , , options] = fake.ai.mock.calls[0] as [string, unknown, unknown, { system: string }]
  expect(options.system).toContain('일상 이야기는 지어내도 된다')
  expect(options.system).toContain('이사·연애·가족 같은 큰 일은 두루뭉술하게만')
  expect(options.system).toContain('이름이나 정확한 위치를 쓰지 않는다')
  expect(prompt).toContain('## 이번 소재: 주말 산책')
  expect(prompt).toContain('## 이번 글에서 쓰지 않는 소재')
  expect(prompt).toContain('## 최근에 사람이 지운 소재 (같은 이야기를 다시 쓰지 않는다)\n1. 기내 화장실 옛날 사진\n2. 점프싯 이야기')
})
