import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fitText, generateDraftText, generateNewPost, perPostChance, regeneratePost } from '../src/lib/services/content-generator'
import { approvePost, createDraft, updateDraft } from '@/lib/services/composer'
import { publishPost } from '@/lib/services/publisher'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { contentFingerprint } from '@/lib/services/post-safety'
import { captureAssetSnapshot, verifyMediaSnapshot } from '@/lib/services/media-integrity'
import { setSetting, setSettings } from '@/lib/settings'
import { savePostFeedback } from '../src/lib/services/post-feedback'
import { topicReady } from '../src/lib/services/topic-readiness'
import type { MediaAssetRow } from '@/lib/services/media-manager'
import { api, db } from './setup'

const fake = vi.hoisted(() => ({
  configured: vi.fn(() => true),
  ai: vi.fn<(...args: unknown[]) => Promise<{ point: string; text: string; topic_tag: string; alt_texts: string[]; needs_review?: boolean; review_reason?: string }>>(),
  reserve: vi.fn<(id: number, count: number, kind: string, guard?: () => boolean, only?: (a: MediaAssetRow) => boolean) => Promise<MediaAssetRow[]>>(),
  usable: vi.fn<() => MediaAssetRow[]>(() => []),
}))

vi.mock('@/lib/clients/claude', () => ({
  ClaudeNotConfiguredError: class extends Error {},
  isClaudeConfigured: fake.configured,
  generateStructured: fake.ai,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/services/media-manager', () => ({
  reserveAssets: fake.reserve,
  listUsableAssets: fake.usable,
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

it('keeps a candidate hidden from review until its batch coordinator marks all styles committed', async () => {
  db.prepare('INSERT INTO candidate_batches(id,requested) VALUES (900,1)').run()
  const result = await generateNewPost({ media: 'none', candidateBatchId: 900 })
  if (!result.ok) throw new Error(result.error)
  const post = getPost(result.postId)!
  expect(post).toMatchObject({ candidate_batch: 900, candidate_ready: 0, text: 'NEW' })
  expect(topicReady([post])).toBe(false)
})

it('keeps the original topic and body in the rewrite context and applies expression-only feedback', async () => {
  const id = draft('AI에게 고맙다고 하는 내 습관')
  db.prepare('UPDATE posts SET point=? WHERE id=?').run('AI에게 느끼는 예의', id)
  savePostFeedback(id, getPost(id)!.content_revision, 'expression_cliche', '억지 다짐으로 끝내지 말기')
  expect(await regeneratePost(id, { expectedRevision: getPost(id)!.content_revision, preserveTopic: true })).toMatchObject({ ok: true })
  expect(fake.ai.mock.calls[0][0]).toContain('AI에게 느끼는 예의')
  expect(fake.ai.mock.calls[0][0]).toContain('AI에게 고맙다고 하는 내 습관')
  expect((fake.ai.mock.calls[0][3] as { system: string }).system).toContain('억지 다짐으로 끝내지 말기')
  expect(getPost(id)?.status).toBe('pending')
})

it.each([false, true])('applies calculation edits while retaining existing review requirements: flagged=%s', async (flagged) => {
  fake.ai.mockResolvedValueOnce({ ...generated, needs_review: flagged, review_reason: flagged ? '사진 촬영 시점을 확인하세요.' : '', point: '남은 횟수를 계산함', variants: [
    { style_name: '짧게', style_description: '짧게', text: '나이에 두 번을 곱해 남은 횟수를 계산했다.' },
    { style_name: '길게', style_description: '길게', text: '계산해보니 남은 횟수가 작아서 놀랐다.' },
  ] } as typeof generated)
    .mockResolvedValueOnce({ point: '함께할 시간이 무한하지 않다는 생각', texts: ['함께할 시간이 끝없이 남은 건 아니라는 생각.', '매번 오는 날처럼 생각했는데 그렇지만은 않다는 생각이 들었다.'], needs_review: false, review_reason: '' } as unknown as typeof generated)
  const result = await generateNewPost({ media: 'none', angle: 'free', styleVariants: 2 })
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(getPost(result.postId)).toMatchObject({ point: '함께할 시간이 무한하지 않다는 생각', text: '함께할 시간이 끝없이 남은 건 아니라는 생각.' })
  if (flagged) expect(getPost(result.postId)?.error).toContain('사진 촬영 시점')
  expect((fake.ai.mock.calls[1][3] as { toolName: string }).toolName).toBe('review_post_calculations')
})

it('preserves generated text for review if the calculation reviewer fails instead of auto-approving it', async () => {
  setSetting('auto_publish', true)
  fake.ai.mockResolvedValueOnce({ ...generated, point: '횟수 계산', variants: [
    { style_name: '짧게', style_description: '짧게', text: '횟수를 계산했다.' },
    { style_name: '길게', style_description: '길게', text: '횟수를 계산해보다가 생각에 잠겼다.' },
  ] } as typeof generated).mockRejectedValueOnce(new Error('Synthetic reviewer interruption'))
  const result = await generateNewPost({ media: 'none', angle: 'free', styleVariants: 2 })
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(getPost(result.postId)).toMatchObject({ text: '횟수를 계산했다.', status: 'pending', error: expect.stringContaining('계산·논리 추가 검토') })
})

it.each([false, true])('passes a free-form topic brief through real generation to the writer (styled=%s)', async (styled) => {
  const brief = { subject: 'AI 도구의 대기 화면', premise: '빠른 도구 앞에서 오히려 조급해지는 마음', approach: '툭 던지는 한마디' }
  if (styled) fake.ai.mockResolvedValueOnce({ ...generated,
    variants: [{ style_name: '한마디', style_description: '짧게', text: '기다리는 시간보다 새로고침하는 손이 더 바쁨.' },
      { style_name: '생각', style_description: '차분하게', text: '기다림을 줄이려고 도구를 쓰는데 내가 더 조급해지는 건 좀 이상하네.' }] } as typeof generated)
  const result = await generateNewPost({ media: 'none', angle: 'free', topicBrief: brief, ...(styled ? { styleVariants: 2 } : {}) })
  expect(result.ok).toBe(true)
  const [prompt, , , options] = fake.ai.mock.calls[0] as [string, unknown, unknown, { system: string; toolName: string }]
  expect(prompt).toContain(JSON.stringify(brief))
  expect(prompt).toContain('기획이나 이번 사용자 요청에 직접 없는 직업·육아 배경 설명')
  expect(prompt).toContain('자유로운 생각·발견')
  expect(prompt).not.toContain('이 관심사 안에서')
  expect(prompt).not.toContain('아침루틴, 홈트, 식단기록')
  expect(options.system).toContain('point는 내부에서 소재를 구분하기 위한 메모')
  expect(options.system).toContain('실제 경험, 해보지 않은 일, 해봤을 법한 일, 가정·상상을 모두 허용한다')
  expect(prompt).not.toContain('구체적으로 제공된 경험만 사용하고')
  expect(options.toolName).toBe(styled ? 'write_post_styles' : 'write_post')
  expect(fake.ai).toHaveBeenCalledOnce()
})

it.each([false, true])('keeps valid drafts with a long review reason (styled=%s) and preserves review requirements', async (styled) => {
  const reason = '소재의 표현과 사실을 확인해 주세요. '.repeat(30)
  fake.ai.mockImplementation(async (...args: unknown[]) => {
    const schema = args[2] as { parse: (value: unknown) => typeof generated }
    return schema.parse({ ...generated, needs_review: true, review_reason: reason,
      variants: [{ style_name: '담백한 한두 줄', style_description: '짧고 담백하게', text: '함께 이야기 나누는 프로젝트를 시작해 볼까 해.' }] })
  })
  const result = await generateDraftText({ extraInstruction: '스하리 1000명 프로젝트',
    ...(styled ? { styles: { count: 1, catalog: [{ name: '담백한 한두 줄', description: '짧고 담백하게' }] } } : {}) })
  expect(result.text).not.toBe('')
  expect(result.reviewReasons?.some((note) => note.includes('소재의 표현과 사실'))).toBe(true)
  expect(fake.ai).toHaveBeenCalledTimes(1)
})

describe('crew topics and learning from what worked', () => {
  beforeEach(() => fake.ai.mockResolvedValue(generated))

  it('writes a crew-life post on its turn and shows the best-performing posts as reference', async () => {
    setSettings({ crew_every_days: 1, crew_count: 5 })
    const won = createDraft({ text: '점프싯이라고 이착륙 때 승무원 앉는 자리야' }, { forceStatus: 'pending' })
    if (!won.ok) throw new Error(won.error)
    db.prepare("UPDATE posts SET status='published', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','-3 days') WHERE id=?").run(won.id)
    db.prepare('INSERT INTO post_metrics(post_id, views, replies) VALUES (?, 72228, 190)').run(won.id)
    const result = await generateDraftText({})
    const prompt = fake.ai.mock.calls[0][0] as string
    expect(prompt).toContain('## 이번 소재 방향: 승무원 시절')
    expect(prompt).toContain('[조회 72,228, 댓글 190] 점프싯이라고')
    expect(result.theme).toBe('crew')
  })

  it('writes a 스하리 project post with the series instructions and pins its topic tag', async () => {
    db.prepare('INSERT INTO metrics_snapshots(followers_count) VALUES (529)').run()
    const id = draft('예전 스하리 글')
    db.prepare("UPDATE posts SET kind='shari' WHERE id=?").run(id)
    expect(await regeneratePost(id)).toMatchObject({ ok: true })
    const prompt = fake.ai.mock.calls.at(-1)![0] as string
    expect(prompt).toContain("'스하리 1000명 프로젝트' 시리즈")
    expect(prompt).not.toContain('## 이번 소재 방향: 승무원 시절')
    // 모델이 준 태그(test) 대신 시리즈 태그
    expect(getPost(id)?.topic_tag).toBe('스하리 1000명 프로젝트')
  })

  it('leaves crew topics out when switched off, when a topic was given, or after two crew posts in a row', async () => {
    setSetting('crew_every_days', 0)
    expect((await generateDraftText({})).theme).toBeNull()
    setSettings({ crew_every_days: 1, crew_count: 5 })
    expect((await generateDraftText({ extraInstruction: '스하리 1000명 프로젝트' })).theme).toBeNull()
    for (const text of ['승무원 때 시차 적응', '비행 끝나고 먹던 것']) {
      const r = createDraft({ text }, { forceStatus: 'pending' })
      if (!r.ok) throw new Error(r.error)
    }
    expect((await generateDraftText({})).theme).toBeNull()
  })
})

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
  fake.usable.mockReset().mockReturnValue([])
  fake.reserve.mockReset().mockImplementation(async (id, count, kind, _guard, only) => {
    expect(getPost(id)?.generation_token).toEqual(expect.any(String))
    const rows = (db.prepare("SELECT * FROM media_assets WHERE status='inbox' AND kind=?")
      .all(kind) as MediaAssetRow[]).filter((a) => !only || only(a)).slice(0, count)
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

it.each([false, true])('posts without a topic tag when the writer leaves it empty, and only asks for widely used tags (styled=%s)', async (styled) => {
  const raw = styled
    ? { point: 'No tag story', topic_tag: '', alt_texts: [], needs_review: false, review_reason: '', variants: [
      { style_name: '짧게', style_description: '짧게', text: '태그 없는 글 하나' },
      { style_name: '길게', style_description: '길게', text: '태그 없는 글 둘' },
    ] }
    : { ...generated, topic_tag: '' }
  // Parse through the real schema the generator hands to Claude, so an empty tag must be accepted there too.
  fake.ai.mockImplementationOnce(async (...args: unknown[]) => (args[2] as { parse: (v: unknown) => typeof generated }).parse(raw))
  const result = await generateNewPost({ media: 'none', angle: 'free', forceStatus: 'pending', ...(styled ? { styleVariants: 2 } : {}) })
  if (!result.ok) throw new Error(result.error)
  expect(getPost(result.postId)?.topic_tag).toBeNull()
  const system = (fake.ai.mock.calls[0][3] as { system?: string }).system ?? ''
  expect(`${fake.ai.mock.calls[0][0]}\n${system}`).toContain('`topic_tag` 은 대부분 빈 문자열로 둔다')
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
  // 2026-12-13 대개편: 승무원 시절·퇴사 소재를 막는 블록은 없앴다 (페르소나가 바뀌었다)
  expect(prompt).not.toContain('## 이번 글에서 쓰지 않는 소재')
  expect(prompt).toContain('## 최근에 사람이 지운 소재 (같은 이야기를 다시 쓰지 않는다)\n1. 기내 화장실 옛날 사진\n2. 점프싯 이야기')
})

describe('variety (2026-11-17 점검)', () => {
  it('rolls length, rests recent topic areas and keeps flight comparisons out of ordinary posts', async () => {
    setSetting('crew_every_days', 0)
    setSetting('recent_topic_areas', JSON.stringify(['baby', 'wife', 'work', 'night']))
    const result = await generateNewPost({ media: 'none', angle: 'daily' })
    if (!result.ok) throw new Error(result.error)
    const [prompt, , , options] = fake.ai.mock.calls.at(-1) as [string, unknown, unknown, { system: string }]
    expect(prompt).toMatch(/## 이번 글의 길이\n\*\*이번 글은 (짧게|보통 길이|조금 길어도)/)
    expect(prompt).toContain('## 이번 소재 영역')
    expect(prompt).not.toMatch(/## 이번 소재 영역\n(딸 육아의 순간|와이프 챙기기|회사와 육아 병행|새벽과 밤)/)
    expect(prompt).not.toContain('승무원 시절이나 비행과 지금을 비교하는 줄')
    expect(options.system).toContain('대부분의 글은 가볍게 쓴다')
    expect(options.system).toContain('"지금 하는 행동 한 줄"로 닫지 않는다')
    const areas = JSON.parse(String(db.prepare("SELECT value FROM settings WHERE key='recent_topic_areas'").pluck().get()))
    expect(JSON.parse(areas)).toHaveLength(5)
  })

  it('picks free and light angles far more often than struggle, and short posts about a third of the time', async () => {
    const { pickAngle, pickLength, pickTopicArea } = await import('../src/lib/services/content-generator')
    const angles: Record<string, number> = {}
    const lengths: Record<string, number> = {}
    for (let i = 0; i < 4000; i++) {
      const a = pickAngle(0.25); angles[a] = (angles[a] ?? 0) + 1
      const l = pickLength(); lengths[l] = (lengths[l] ?? 0) + 1
    }
    expect(angles.free).toBeGreaterThan(angles.struggle * 2.5)
    expect(angles.question / 4000).toBeGreaterThan(0.2)
    expect(lengths.short / 4000).toBeGreaterThan(0.28)
    expect(lengths.short / 4000).toBeLessThan(0.42)
    // 쉬는 영역은 고르지 않는다. 다 쉬고 있으면 아무거나
    for (let i = 0; i < 200; i++) expect(['baby', 'wife', 'work', 'night']).not.toContain(pickTopicArea(['baby', 'wife', 'work', 'night']))
    expect(pickTopicArea(['baby'], () => 0)).toBe('wife')
  })
})

it('puts a crew uniform photo on every other shari post, and only a uniform photo (2026-11-27, turns 2026-11-28)', async () => {
  const food = asset('food.jpg').assetId
  db.prepare("UPDATE media_assets SET subject='scene', category='food_korean' WHERE id=?").run(food)
  const casual = asset('casual.jpg').assetId
  db.prepare("UPDATE media_assets SET subject='person', category='casual_selfie' WHERE id=?").run(casual)
  const uniform = asset('uniform.jpg').assetId
  db.prepare("UPDATE media_assets SET subject='person', category='uniform_mirror' WHERE id=?").run(uniform)
  fake.usable.mockImplementation(() => db.prepare("SELECT * FROM media_assets WHERE status='inbox'").all() as MediaAssetRow[])
  const slot = () => {
    const id = draft('', 'draft')
    db.prepare("UPDATE posts SET kind='shari' WHERE id=?").run(id)
    return id
  }
  // 기록이 없으면 첫 글부터 유니폼 사진 — 음식·사복 사진은 고르지 않는다
  const first = slot()
  expect(await generateNewPost({ slotPostId: first, media: 'uniform' })).toMatchObject({ ok: true })
  expect(getPostMedia(first).map((m) => m.asset_id)).toEqual([uniform])
  expect(fake.ai.mock.calls.at(-1)![0]).toContain('승무원 시절 유니폼 사진 한 장이 같이 올라간다')

  // 앞 글에 사진이 붙었으니 이번엔 글만 — 사진을 고르지도 않는다
  fake.reserve.mockClear()
  const second = slot()
  expect(await generateNewPost({ slotPostId: second, media: 'uniform' })).toMatchObject({ ok: true })
  expect(fake.reserve).not.toHaveBeenCalled()
  expect(getPost(second)?.media_type).toBe('TEXT')
  expect(fake.ai.mock.calls.at(-1)![0]).not.toContain('## 사진')

  // 다시 사진 차례여도 쓸 수 있는 유니폼 사진이 없으면 글만
  db.prepare("UPDATE media_assets SET status='used' WHERE id=?").run(uniform)
  const third = slot()
  expect(await generateNewPost({ slotPostId: third, media: 'uniform' })).toMatchObject({ ok: true })
  expect(fake.reserve).not.toHaveBeenCalled()
  expect(getPost(third)?.media_type).toBe('TEXT')
})

it('writes a cabin TMI slot from the picked topic as a text-only crew post with the series tag (2026-11-19)', async () => {
  setSetting('cabin_series_log', '')
  const id = draft('', 'draft')
  db.prepare("UPDATE posts SET kind='cabin' WHERE id=?").run(id)
  const result = await generateNewPost({ slotPostId: id, media: 'none' })
  if (!result.ok) throw new Error(result.error)
  const [prompt] = fake.ai.mock.calls.at(-1) as [string]
  expect(prompt).toContain("'승무원만 아는 기내 TMI' 시리즈")
  expect(prompt).toContain('이번 소재: 승무원은 기내에서 신발을 갈아 신는다')
  // 승무원 차례로 쓰므로 '승무원 시절은 쓰지 않는다' 가 붙지 않는다
  expect(prompt).toContain('## 이번 소재 방향: 승무원 시절')
  expect(prompt).not.toContain('## 이번 글에서 쓰지 않는')
  expect(getPost(id)).toMatchObject({ kind: 'cabin', topic_tag: '승무원', theme: 'crew', media_type: 'TEXT' })
})

describe("slots follow the flags set at planning time (2026-11-28 'N days, M posts')", () => {
  const slotWith = (plan: string | null) => {
    const id = draft('', 'draft')
    db.prepare('UPDATE posts SET slot_plan=? WHERE id=?').run(plan, id)
    return id
  }

  it('puts a photo on a photo slot and none on others, without rolling the dice again', async () => {
    asset('flagged.jpg')
    fake.usable.mockImplementation(() => db.prepare("SELECT * FROM media_assets WHERE status='inbox'").all() as MediaAssetRow[])
    // 비율로는 사진이 나올 수 없는 설정이어도 사진 자리면 사진
    setSettings({ media_every_days: 0 })
    const photo = slotWith('["photo"]')
    expect(await generateNewPost({ slotPostId: photo, media: 'auto' })).toMatchObject({ ok: true })
    expect(getPostMedia(photo)).toHaveLength(1)
    // 사진이 넉넉하고 비율이 높아도 표시 없는 자리는 글만
    setSettings({ media_every_days: 1, media_count: 5 })
    asset('spare.jpg')
    fake.reserve.mockClear()
    const text = slotWith('[]')
    expect(await generateNewPost({ slotPostId: text, media: 'auto' })).toMatchObject({ ok: true })
    expect(fake.reserve).not.toHaveBeenCalled()
    expect(getPost(text)?.media_type).toBe('TEXT')
  })

  it('writes a question post or a crew post on its slot, and neither on a plain slot', async () => {
    setSettings({ crew_every_days: 1, crew_count: 5, question_every_days: 1, question_count: 5 })
    const question = slotWith('["question"]')
    await generateNewPost({ slotPostId: question, media: 'auto' })
    expect(getPost(question)).toMatchObject({ angle: 'question', theme: null })
    const crew = slotWith('["crew"]')
    await generateNewPost({ slotPostId: crew, media: 'auto' })
    expect(getPost(crew)?.theme).toBe('crew')
    const plain = slotWith('[]')
    await generateNewPost({ slotPostId: plain, media: 'auto' })
    expect(getPost(plain)?.theme).toBeNull()
    expect(getPost(plain)?.angle).not.toBe('question')
  })

  it('turns N days, M posts into a per-post chance for posts without flags', () => {
    const base = { posts_per_day_min: 4, posts_per_day_max: 6, coupang_every_days: 2, coupang_count: 3, shari_every_days: 2, shari_count: 1, cabin_every_days: 3, cabin_count: 1 }
    // 하루 일상글 5개 - 스하리 0.5 - 기내 0.33 = 일반 4.17개, 3일에 4개(하루 1.33개) → 0.32 (2026-12-13: 쿠팡글은 따로 센다)
    expect(perPostChance(base, 3, 4)).toBeCloseTo(0.32, 2)
    expect(perPostChance(base, 0, 4)).toBe(0)
    expect(perPostChance({ ...base, posts_per_day_min: 1, posts_per_day_max: 1 }, 1, 5)).toBe(1)
    // 스하리를 2일에 2개로 — 일반글이 하루 0.5개 줄어 3.67개 → 0.36
    expect(perPostChance({ ...base, shari_count: 2 }, 3, 4)).toBeCloseTo(0.364, 2)
  })
})

it('does not send a post to review for what the photo shows — photo screening already judged it (2026-12-05)', async () => {
  await generateDraftText({})
  const [prompt, json, , options] = fake.ai.mock.calls.at(-1) as [string, { properties: Record<string, { description: string }> }, unknown, { system?: string }]
  const all = `${prompt}\n${options?.system ?? ''}`
  expect(all).toContain('사진 속에 보이는 것(로고, 브랜드, 비행기 등록번호, 번호판, 간판, 명찰, 배경)은 사진 검사가 이미 본 것이라 검토 사유가 아니다')
  expect(all).toContain('시리즈 지시가 권한 자기소개(직업병, 자주 하는 말, 특이사항 같은 것)를 쓴 것도 검토 사유가 아니다')
  expect(json.properties.needs_review.description).toContain('사진 검사가 보므로 사유가 아니다')
})
