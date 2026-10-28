import { beforeEach, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { candidateBatches, chooseVariant, deleteVariant, discardBatch, discardTopic, prepareTopicRewrite, requestCandidates, topicAngles } from '../src/lib/services/post-candidates'
import { savePostFeedback } from '../src/lib/services/post-feedback'
import { stylePreferences, styleCatalog, upsertStyle } from '../src/lib/services/writing-styles'
import { listDeletionRules } from '../src/lib/services/deletion-rules'
import { cancelCandidateBatch } from '../src/lib/services/candidate-progress'
import { generationHistoryDetail } from '../src/lib/services/generation-history'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), plan: vi.fn(), usable: vi.fn(() => [] as unknown[]) }))
vi.mock('../src/lib/services/topic-planner', () => ({ planTopicBriefs: mocks.plan }))
vi.mock('../src/lib/services/candidate-media', () => ({ prepareCandidateMedia: async (count: number, media: unknown) => ({
  materials: Array.from({ length: count }, () => ({ media, snapshots: undefined })), contexts: [], images: [],
}) }))
vi.mock('@/lib/services/content-generator', () => ({
  ANGLES: { free: {}, question: {}, daily: {}, struggle: {}, tip: { prompt: '방법을 공유한다' }, progress: {} },
  generateNewPost: mocks.generate,
  resolveMediaPlan: (p: unknown) => p,
}))
vi.mock('@/lib/services/media-manager', () => ({ listUsableAssets: mocks.usable }))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => false }))

const STYLES = ['담백한 한두 줄', '친구한테 수다', '혼잣말 메모', '장면 묘사', '질문으로 끝맺기']
let topic = 0

/** 생성기 대신 — 첫 글은 사진을 잡고, 나머지 4개는 같은 주제 묶음의 형제 글 (실제 생성기와 같은 모양) */
function fakeTopic(opts: { angle?: string; media?: unknown }) {
  topic++
  const lead = createDraft({ text: `Topic ${topic} ${STYLES[0]}`, media_type: opts.media === 1 ? 'IMAGE' : 'TEXT' }, { forceStatus: 'pending' })
  if (!lead.ok) throw new Error(lead.error)
  db.prepare('UPDATE posts SET topic_group=?, style_id=?, angle=?, point=? WHERE id=?').run(lead.id, upsertStyle(STYLES[0], 'd'), opts.angle ?? null, `Point ${topic}`, lead.id)
  if (opts.media === 1) {
    const asset = Number(db.prepare(`INSERT INTO media_assets(filename,path,kind,status,used_by_post_id,screen_state,source_sha256)
      VALUES (?,?,'image','reserved',?,'passed','a')`).run(`t${topic}.jpg`, `/synthetic/t${topic}.jpg`, lead.id).lastInsertRowid)
    db.prepare(`INSERT INTO post_media(post_id,kind,local_path,position,asset_id) VALUES (?,'image',?,0,?)`).run(lead.id, `/synthetic/t${topic}.jpg`, asset)
  }
  for (const name of STYLES.slice(1)) {
    const sib = createDraft({ text: `Topic ${topic} ${name}`, media_type: opts.media === 1 ? 'IMAGE' : 'TEXT' }, { forceStatus: 'pending' })
    if (!sib.ok) throw new Error(sib.error)
    db.prepare('UPDATE posts SET topic_group=?, style_id=?, angle=?, point=? WHERE id=?').run(lead.id, upsertStyle(name, 'd'), opts.angle ?? null, `Point ${topic}`, sib.id)
  }
  return { ok: true, postId: lead.id }
}

beforeEach(() => {
  vi.useRealTimers()
  topic = 0
  mocks.usable.mockReset().mockReturnValue([])
  mocks.generate.mockReset().mockImplementation(async (opts: { angle?: string; media?: unknown }) => fakeTopic(opts))
  mocks.plan.mockReset().mockImplementation(async ({ count }: { count: number }) => Array.from({ length: count }, (_, i) => ({
    subject: `새 소재 ${i}`, premise: `새로운 생각 ${i}`, approach: `자유롭게 ${i}`,
  })))
})

const waitFinished = () => vi.waitFor(() => expect(candidateBatches().every((b) => b.finished)).toBe(true))
const group = (lead: number) => (db.prepare('SELECT id FROM posts WHERE topic_group=? ORDER BY id').all(lead) as { id: number }[]).map((r) => r.id)
const leads = (batch: number) => (db.prepare('SELECT id FROM posts WHERE candidate_batch=? AND topic_group=id ORDER BY id').all(batch) as { id: number }[]).map((r) => r.id)

it('leaves automatic topic expression open while respecting an explicit angle', () => {
  expect(topicAngles(5)).toEqual(Array(5).fill('free'))
  expect(topicAngles(3, 'tip')).toEqual(['tip', 'tip', 'tip'])
  expect(topicAngles(7)).toHaveLength(7)
})

it('makes the topics in the background, five styles each, and asks for five styles per call', async () => {
  const r = requestCandidates({ topics: 3, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(mocks.generate).toHaveBeenCalledTimes(3)
  expect(mocks.generate.mock.calls.every((c) => c[0].styleVariants === 5 && c[0].forceStatus === 'pending')).toBe(true)
  expect(mocks.plan).toHaveBeenCalledOnce()
  expect(mocks.generate.mock.calls.every((c) => c[0].angle === 'free')).toBe(true)
  expect(new Set(mocks.generate.mock.calls.map((c) => c[0].topicBrief.subject)).size).toBe(3)
  expect(leads(r.batchId)).toHaveLength(3)
  expect((db.prepare('SELECT COUNT(*) AS n FROM posts WHERE candidate_batch=?').get(r.batchId) as { n: number }).n).toBe(15)
})

it('approving another style moves the photo to it, removes the rest of the topic, and logs the choice', async () => {
  mocks.usable.mockReturnValue([{}, {}])
  const r = requestCandidates({ topics: 2, media: 1 })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  const [lead, other] = leads(r.batchId)
  const members = group(lead)
  const pick = members[3]
  expect(getPostMedia(lead)).toHaveLength(1)
  const chosen = chooseVariant(pick)
  if (!chosen.ok) throw new Error(chosen.error)
  expect(chosen.removed).toBe(4)
  expect(getPostMedia(pick)).toHaveLength(1)
  expect(db.prepare('SELECT used_by_post_id AS o, status FROM media_assets WHERE filename=?').get('t1.jpg')).toEqual({ o: pick, status: 'reserved' })
  expect(members.filter((id) => id !== pick).map((id) => getPost(id))).toEqual([undefined, undefined, undefined, undefined])
  expect(getPost(pick)).toMatchObject({ topic_group: null, candidate_batch: null, content_revision: chosen.revision })
  const history = generationHistoryDetail(r.batchId)!
  expect(history.links).toHaveLength(10)
  expect(history.links.find(row => row.id === pick)).toMatchObject({ status: 'pending' })
  expect(history.links.filter(row => members.includes(row.id) && row.id !== pick).every(row => row.status === null)).toBe(true)
  // 다른 주제는 그대로다
  expect(group(other)).toHaveLength(5)
  const prefs = Object.fromEntries(stylePreferences().map((p) => [p.name, [p.chosen, p.notChosen]]))
  expect(prefs[STYLES[3]]).toEqual([1, 0])
  expect(prefs[STYLES[0]]).toEqual([0, 1])
})

it('deleting the style that holds the photo hands the photo to the next one', async () => {
  mocks.usable.mockReturnValue([{}])
  const r = requestCandidates({ topics: 1, media: 1 })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  const [lead] = leads(r.batchId)
  const [, second] = group(lead)
  expect(deleteVariant(lead, '너무 짧다')).toMatchObject({ ok: true, message: expect.stringContaining('쓰지 말 것') })
  expect(getPost(lead)).toBeUndefined()
  expect(getPostMedia(second)).toHaveLength(1)
  expect(group(second)).toHaveLength(4)
  expect(listDeletionRules().map((x) => x.rule)).toEqual(['너무 짧다'])
  expect(stylePreferences().find((p) => p.name === STYLES[0])).toMatchObject({ deleted: 1 })
})

it('discards a whole batch and releases its photos', async () => {
  mocks.usable.mockReturnValue([{}, {}])
  const r = requestCandidates({ topics: 2, media: 1 })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(discardBatch(r.batchId, null)).toMatchObject({ ok: true, message: '10개를 지웠습니다.' })
  expect(db.prepare("SELECT COUNT(*) AS n FROM media_assets WHERE status='inbox' AND used_by_post_id IS NULL").get()).toEqual({ n: 2 })
  expect(candidateBatches()).toEqual([])
  expect(listDeletionRules()).toEqual([])
})

it('counts only photos with the chosen subject when a person or no-person photo is requested', () => {
  mocks.usable.mockReturnValue([{ subject: 'person', active_variant_id: 1 }, { subject: 'scene', active_variant_id: 2 }, { subject: 'scene', active_variant_id: 3 }])
  expect(requestCandidates({ topics: 2, media: 1, subject: 'person' })).toMatchObject({ ok: false, error: expect.stringContaining('인물 사진 2개가 필요한데 쓸 수 있는 것이 1개') })
  expect(requestCandidates({ topics: 3, media: 1, subject: 'scene' })).toMatchObject({ ok: false, error: expect.stringContaining('인물 없는 사진 3개가 필요한데 쓸 수 있는 것이 2개') })
})

it('checks photo stock per topic, not per style, and counts failed topics', async () => {
  mocks.usable.mockReturnValue([{}, {}])
  expect(requestCandidates({ topics: 3, media: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('사진 3개가 필요한데 쓸 수 있는 것이 2개') })
  expect(requestCandidates({ topics: 11, media: 'none' })).toMatchObject({ ok: false })
  mocks.generate.mockResolvedValueOnce({ ok: false, error: 'Synthetic overload' })
  const r = requestCandidates({ topics: 2, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(candidateBatches()).toEqual([expect.objectContaining({ made: 1, failed: 1, lastError: 'Synthetic overload' })])
})

it('keeps an entirely failed batch visible until its error is acknowledged', async () => {
  mocks.generate.mockResolvedValue({ ok: false, error: 'Synthetic overload' })
  const r = requestCandidates({ topics: 2, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(candidateBatches()).toEqual([expect.objectContaining({ id: r.batchId, made: 0, failed: 2, lastError: 'Synthetic overload', finished: true })])
  const { dismissBatchErrorAction } = await import('../src/app/queue/actions')
  expect(await dismissBatchErrorAction(r.batchId, 'Synthetic overload')).toMatchObject({ ok: true })
  expect(candidateBatches()).toEqual([])
})

it('finalizes a batch even when preparation fails before workers start', async () => {
  mocks.plan.mockRejectedValueOnce(new Error('Synthetic planning failure'))
  const r = requestCandidates({ topics: 3, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(candidateBatches()).toEqual([expect.objectContaining({ requested: 3, made: 0, failed: 3, lastError: 'Synthetic planning failure', finished: true })])
  expect(mocks.generate).not.toHaveBeenCalled()
})

it('does not expire or discard a live batch when its creation time is old', async () => {
  let release!: () => void
  mocks.generate.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(fakeTopic({})) }))
  const r = requestCandidates({ topics: 1, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  db.prepare("UPDATE candidate_batches SET created_at='2020-01-01T00:00:00Z' WHERE id=?").run(r.batchId)
  expect(candidateBatches()).toEqual([expect.objectContaining({ finished: false, failed: 0, lastError: null })])
  expect(discardBatch(r.batchId, null)).toMatchObject({ ok: false, message: expect.stringContaining('만드는 중') })
  await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce())
  release()
  await waitFinished()
  expect(candidateBatches()).toEqual([expect.objectContaining({ finished: true, made: 1, failed: 0 })])
})

it('counts interrupted topics and retains their recovery message even with no generated posts', () => {
  db.prepare("INSERT INTO candidate_batches(requested,made,created_at) VALUES (3,1,'2020-01-01T00:00:00Z')").run()
  const [batch] = candidateBatches()
  expect(batch).toMatchObject({ requested: 3, made: 1, failed: 2, finished: true, lastError: expect.stringContaining('일부만') })
  expect(discardBatch(batch.id, null)).toMatchObject({ ok: true })
  expect(candidateBatches()).toEqual([])
})

it('reports partial batch deletion so the UI keeps the remaining posts visible', async () => {
  const r = requestCandidates({ topics: 1, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  const [lead] = leads(r.batchId)
  db.prepare("UPDATE posts SET status='approved', publish_requested_at='2026-01-01T00:00:00Z' WHERE id=?").run(lead)
  expect(discardBatch(r.batchId, null)).toMatchObject({ ok: false, message: expect.stringContaining('1개는 처리 중') })
  expect(getPost(lead)).toBeDefined()
  expect(candidateBatches()).toHaveLength(1)
})

it('mixes the style catalog each time and keeps liked styles in it', () => {
  for (let i = 0; i < 20; i++) upsertStyle(`Style ${i}`, 'd')
  const liked = upsertStyle('Liked style', 'd')
  db.prepare("INSERT INTO style_choices(style_id, outcome) VALUES (?, 'chosen')").run(liked)
  let seed = 0
  const a = styleCatalog(8, () => ((seed = (seed * 9301 + 49297) % 233280) / 233280))
  const b = styleCatalog(8, () => ((seed = (seed * 9301 + 49297) % 233280) / 233280))
  expect(a[0].name).toBe('Liked style')
  expect(a.map((x) => x.name)).not.toEqual(b.map((x) => x.name))
  expect(upsertStyle(' liked  style ', 'other')).toBe(liked)
})

it('deletes one whole topic at once, releasing its photo and leaving other topics alone', async () => {
  mocks.usable.mockReturnValue([{}, {}])
  const r = requestCandidates({ topics: 2, media: 1 })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  const [first, second] = leads(r.batchId)
  expect(discardTopic(first, '주제가 너무 뻔하다')).toMatchObject({ ok: true, message: expect.stringContaining('주제의 글 5개를 지웠습니다') })
  expect(group(first)).toEqual([])
  expect(db.prepare('SELECT status, used_by_post_id AS o FROM media_assets WHERE filename=?').get('t1.jpg')).toEqual({ status: 'inbox', o: null })
  expect(group(second)).toHaveLength(5)
  expect(listDeletionRules().map((x) => x.rule)).toEqual(['주제가 너무 뻔하다'])
  // 주제 삭제는 스타일 탓이 아니라 기록하지 않는다
  expect(stylePreferences()).toEqual([])
  expect(discardTopic(first, null)).toMatchObject({ ok: false })
})

const discarded = () => (db.prepare('SELECT point FROM discarded_topics ORDER BY id').all() as { point: string }[]).map((r) => r.point)

it('prepares a sibling style rewrite with the same photo and keeps the other styles', async () => {
  mocks.usable.mockReturnValue([{}])
  const r = requestCandidates({ topics: 1, media: 1 })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  const [lead] = leads(r.batchId)
  const [, sibling] = group(lead)
  const revision = getPost(sibling)!.content_revision
  expect(prepareTopicRewrite(sibling, revision)).toMatchObject({ ok: true, revision: revision + 1 })
  expect(group(lead)).toHaveLength(5)
  expect(getPostMedia(sibling)).toHaveLength(1)
  expect(getPostMedia(lead)).toHaveLength(0)
  expect(prepareTopicRewrite(sibling, revision)).toMatchObject({ ok: false })
})

it('allows reviewing a completed topic while another topic in its batch is still running', async () => {
  let finish!: () => void
  mocks.generate.mockImplementationOnce(async opts => fakeTopic(opts))
    .mockImplementationOnce(opts => new Promise(resolve => { finish = () => resolve(fakeTopic(opts)) }))
  const r = requestCandidates({ topics: 2, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await vi.waitFor(() => expect(leads(r.batchId)).toHaveLength(1))
  const [lead] = leads(r.batchId)
  expect(candidateBatches()[0].finished).toBe(false)
  expect(prepareTopicRewrite(lead, getPost(lead)!.content_revision)).toMatchObject({ ok: true })
  expect(chooseVariant(lead)).toMatchObject({ ok: true })
  expect(getPost(lead)?.candidate_batch).toBeNull()
  finish()
  await waitFinished()
  expect(candidateBatches()[0]).toMatchObject({ made: 2, failed: 0 })
})

it('allows an approved standalone post to enter the existing reapproval-on-rewrite flow', () => {
  const created = createDraft({ text: '기존 소재' }, { forceStatus: 'approved' })
  if (!created.ok) throw new Error(created.error)
  expect(prepareTopicRewrite(created.id, getPost(created.id)!.content_revision)).toMatchObject({ ok: true })
})

it.each(['styles', 'topic', 'batch'])('does not infer dislike of a topic after expression feedback when deleting %s', async (mode) => {
  const r = requestCandidates({ topics: 1, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  db.prepare("UPDATE posts SET generated_by='ai'").run()
  const [lead] = leads(r.batchId)
  const members = group(lead)
  savePostFeedback(lead, getPost(lead)!.content_revision, 'expression_forced')
  if (mode === 'topic') discardTopic(lead, null)
  else if (mode === 'batch') discardBatch(r.batchId, null)
  else for (const id of members) deleteVariant(id, null)
  expect(discarded()).toEqual([])
})

const requestKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

it('replays the same candidate request after response loss without generating another batch', async () => {
  const req = { topics: 2, media: 'none' as const, requestKey }
  const first = requestCandidates(req)
  if (!first.ok) throw new Error(first.error)
  expect(requestCandidates(req)).toEqual({ ok: true, batchId: first.batchId, reused: true })
  await waitFinished()
  expect(requestCandidates(req)).toEqual({ ok: true, batchId: first.batchId, reused: true })
  expect(mocks.generate).toHaveBeenCalledTimes(2)
  expect(mocks.plan).toHaveBeenCalledOnce()
  expect(db.prepare('SELECT COUNT(*) AS n FROM candidate_batches').get()).toEqual({ n: 1 })
  expect(requestCandidates({ ...req, topics: 3 })).toMatchObject({ ok: false, error: expect.stringContaining('내용이 변경') })
})

it('replays before checking depleted media stock and retains the receipt after batch contents are discarded', async () => {
  mocks.usable.mockReturnValue([{}])
  const req = { topics: 1, media: 1 as const, requestKey }
  const first = requestCandidates(req)
  if (!first.ok) throw new Error(first.error)
  await waitFinished()
  mocks.usable.mockReturnValue([])
  expect(requestCandidates(req)).toMatchObject({ ok: true, batchId: first.batchId, reused: true })
  discardBatch(first.batchId, null)
  expect(requestCandidates(req)).toMatchObject({ ok: true, batchId: first.batchId, reused: true })
  expect(mocks.generate).toHaveBeenCalledOnce()
})

it('rolls back candidate acceptance if its request receipt cannot be saved', () => {
  db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON work_state BEGIN SELECT RAISE(ABORT,'Synthetic receipt failure'); END")
  expect(() => requestCandidates({ topics: 1, media: 'none', requestKey })).toThrow('Synthetic receipt failure')
  expect(db.prepare('SELECT * FROM candidate_batches').all()).toEqual([])
  expect(mocks.generate).not.toHaveBeenCalled()
})

it('reuses the persisted candidate receipt after module restart', async () => {
  const req = { topics: 1, media: 'none' as const, requestKey }
  const first = requestCandidates(req)
  if (!first.ok) throw new Error(first.error)
  await waitFinished()
  vi.resetModules()
  const reloaded = await import('../src/lib/services/post-candidates')
  expect(reloaded.requestCandidates(req)).toMatchObject({ ok: true, batchId: first.batchId, reused: true })
  expect(mocks.generate).toHaveBeenCalledOnce()
})

it('requires a valid request key at the server action boundary and reuses accepted requests', async () => {
  const { generatePostAction } = await import('../src/app/queue/actions')
  const form = new FormData()
  form.set('topics', '1')
  form.set('media', 'none')
  expect(await generatePostAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining('요청 번호') })
  expect(mocks.generate).not.toHaveBeenCalled()
  form.set('request_id', requestKey)
  expect(await generatePostAction(null, form)).toMatchObject({ ok: true })
  await waitFinished()
  expect(await generatePostAction(null, form)).toMatchObject({ ok: true, message: expect.stringContaining('이미 접수') })
  expect(mocks.generate).toHaveBeenCalledOnce()
})

it('passes open-ended briefs to writers instead of assigning one persona interest to each', async () => {
  db.prepare('DELETE FROM personas').run()
  db.prepare("INSERT INTO personas(name, interests) VALUES ('Synthetic', '- 아침 루틴:\nx\n- 러닝:\nx\n- 카페:\nx')").run()
  const r = requestCandidates({ topics: 4, media: 'none', angle: 'tip', extra: 'AI 도구에 관한 생각' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(mocks.plan).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 4, media: 'none', angle: '방법을 공유한다', extra: 'AI 도구에 관한 생각' }))
  expect(mocks.generate.mock.calls.map((c) => c[0].topic)).toEqual([null, null, null, null])
  expect(mocks.generate.mock.calls.map((c) => c[0].topicBrief.subject)).toEqual(['새 소재 0', '새 소재 1', '새 소재 2', '새 소재 3'])
  expect(mocks.generate.mock.calls.every((c) => c[0].angle === 'tip')).toBe(true)
})

it('cancels during planning without starting writers and keeps a dismissible outcome', async () => {
  let finish!: (value: unknown) => void
  mocks.plan.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const r = requestCandidates({ topics: 3, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await vi.waitFor(() => expect(candidateBatches()[0]).toMatchObject({ stage: 'planning', started: 0 }))
  expect(cancelCandidateBatch(r.batchId)).toMatchObject({ ok: true })
  finish([null, null, null])
  await waitFinished()
  expect(mocks.generate).not.toHaveBeenCalled()
  expect(candidateBatches()[0]).toMatchObject({ stage: 'cancelled', cancelled: 3, made: 0, failed: 0, finished: true })
  expect(discardBatch(r.batchId, null)).toMatchObject({ ok: true })
  expect(candidateBatches()).toEqual([])
})

it('finishes active topics but never starts queued topics after cancellation', async () => {
  const finish: (() => void)[] = []
  mocks.generate.mockImplementation(opts => new Promise(resolve => { finish.push(() => resolve(fakeTopic(opts))) }))
  const r = requestCandidates({ topics: 5, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await vi.waitFor(() => expect(finish).toHaveLength(2))
  expect(candidateBatches()[0]).toMatchObject({ stage: 'writing', started: 2 })
  cancelCandidateBatch(r.batchId)
  finish.forEach(resolve => resolve())
  await waitFinished()
  expect(mocks.generate).toHaveBeenCalledTimes(2)
  expect(candidateBatches()[0]).toMatchObject({ made: 2, failed: 0, cancelled: 3, stage: 'cancelled' })
  expect(leads(r.batchId)).toHaveLength(2)
})

it('remembers what a deleted topic was about, once per topic, so the next batch does not write it again', async () => {
  const r = requestCandidates({ topics: 3, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  db.prepare("UPDATE posts SET generated_by='ai'").run()
  const [first, second] = leads(r.batchId)
  discardTopic(first, null)
  expect(discarded()).toEqual(['Point 1'])
  // 스타일 하나를 지우는 것은 소재 탓이 아니다 — 마지막 하나까지 지웠을 때만 남긴다
  const members = group(second)
  for (const id of members.slice(0, 4)) deleteVariant(id, null)
  expect(discarded()).toEqual(['Point 1'])
  deleteVariant(members[4], null)
  expect(discarded()).toEqual(['Point 1', 'Point 2'])
  discardBatch(r.batchId, null)
  expect(discarded()).toEqual(['Point 1', 'Point 2', 'Point 3'])
})
