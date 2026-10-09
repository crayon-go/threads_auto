import { beforeEach, expect, it, vi } from 'vitest'
import { createDraft } from '@/lib/services/composer'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { candidateBatches, chooseVariant, deleteVariant, discardBatch, discardTopic, requestCandidates, topicAngles } from '../src/lib/services/post-candidates'
import { stylePreferences, styleCatalog, upsertStyle } from '../src/lib/services/writing-styles'
import { listDeletionRules } from '../src/lib/services/deletion-rules'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), usable: vi.fn(() => [] as unknown[]) }))
vi.mock('@/lib/services/content-generator', () => ({
  ANGLES: { question: {}, daily: {}, struggle: {}, tip: {}, progress: {} },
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
})

const waitFinished = () => vi.waitFor(() => expect(candidateBatches().every((b) => b.finished)).toBe(true))
const group = (lead: number) => (db.prepare('SELECT id FROM posts WHERE topic_group=? ORDER BY id').all(lead) as { id: number }[]).map((r) => r.id)
const leads = (batch: number) => (db.prepare('SELECT id FROM posts WHERE candidate_batch=? AND topic_group=id ORDER BY id').all(batch) as { id: number }[]).map((r) => r.id)

it('gives each topic a different angle unless the person fixed one', () => {
  expect(new Set(topicAngles(5)).size).toBe(5)
  expect(topicAngles(3, 'tip')).toEqual(['tip', 'tip', 'tip'])
  expect(topicAngles(7)).toHaveLength(7)
})

it('makes the topics in the background, five styles each, and asks for five styles per call', async () => {
  const r = requestCandidates({ topics: 3, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  expect(mocks.generate).toHaveBeenCalledTimes(3)
  expect(mocks.generate.mock.calls.every((c) => c[0].styleVariants === 5 && c[0].forceStatus === 'pending')).toBe(true)
  expect(new Set(mocks.generate.mock.calls.map((c) => c[0].angle)).size).toBe(3)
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

it('gives every topic in a batch its own interest so topics made side by side do not pick the same one', async () => {
  db.prepare('DELETE FROM personas').run()
  db.prepare("INSERT INTO personas(name, interests) VALUES ('Synthetic', '- 아침 루틴:\nx\n- 러닝:\nx\n- 카페:\nx')").run()
  const r = requestCandidates({ topics: 4, media: 'none' })
  if (!r.ok) throw new Error(r.error)
  await waitFinished()
  const topics = mocks.generate.mock.calls.map((c) => c[0].topic)
  expect(topics.filter(Boolean).sort()).toEqual(['러닝', '아침 루틴', '카페'])
  // 관심사보다 주제가 많으면 남는 것은 자유 소재다
  expect(topics.filter((t) => t === null)).toHaveLength(1)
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
