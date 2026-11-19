import { beforeEach, describe, expect, it, vi } from 'vitest'
import { approvePost, createDraft } from '@/lib/services/composer'
import { getPost } from '@/lib/services/queue'
import { replyPublishBlockReason } from '@/lib/services/reply-safety'
import { replyLevel } from '@/lib/services/reply-level'
import { commentStats, listCommentGroups, markCaution, replyDraftTargets } from '../src/lib/services/comment-threads'
import { applyCautionRules, cautionRule, draftPendingReplies, draftReplyFor, draftRequestedReply, getReply, ignoreReply, replyTurn, resetReply, saveManualReply, scoreSpam } from '../src/lib/services/reply-monitor'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), claude: vi.fn(() => false), structured: vi.fn() }))
vi.mock('@/lib/services/content-generator', () => ({ generateReplyText: mocks.generate }))
vi.mock('@/lib/clients/claude', () => ({
  isClaudeConfigured: mocks.claude,
  generateStructured: mocks.structured,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/services/reply-monitor', async () => await import('../src/lib/services/reply-monitor'))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }))

beforeEach(() => {
  mocks.generate.mockReset().mockResolvedValue({ ok: true, text: 'Synthetic answer', mocked: false })
  mocks.claude.mockReset().mockReturnValue(false)
  mocks.structured.mockReset()
})

function root(media = 'root') {
  const draft = createDraft({ text: `Root ${media}` }, { forceStatus: 'pending' })
  if (!draft.ok) throw new Error(draft.error)
  db.prepare("UPDATE posts SET status='published', threads_media_id=?, permalink=?, published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?")
    .run(media, `https://threads.example/${media}`, draft.id)
  return draft.id
}

function comment(rootId: number, id: string, parent: string | null, opts: { text?: string; owned?: boolean; author?: string; at?: string } = {}) {
  return Number(db.prepare(`INSERT INTO incoming_replies
    (threads_reply_id,root_post_id,parent_reply_id,text,author_username,is_reply_owned_by_me,spam_score,timestamp)
    VALUES (?,?,?,?,?,?,0,?)`).run(id, rootId, parent, opts.text ?? `Text ${id}`, opts.author ?? `user_${id}`,
    opts.owned ? 1 : 0, opts.at ?? null).lastInsertRowid)
}

function ownPost(rootId: number, type: 'reply' | 'self_thread', media: string, replyTo: string, text = `Own ${media}`) {
  db.prepare(`INSERT INTO posts(type,text,status,threads_media_id,reply_to_threads_id,parent_post_id)
    VALUES (?,?,'published',?,?,?)`).run(type, text, media, replyTo, rootId)
}

it('moves reviewed follow-ups to ignored and restores their follow-up category without drafting', () => {
  const rootId = root()
  comment(rootId, 'parent', 'root')
  const follow = comment(rootId, 'follow', 'parent')
  const deep = comment(rootId, 'deep', 'follow')
  expect(commentStats().buckets.follow_up).toBe(2)
  expect(ignoreReply(follow).ok).toBe(true)
  expect(ignoreReply(deep).ok).toBe(true)
  expect(commentStats().buckets).toMatchObject({ ignored: 2, follow_up: 0, declined: 0 })
  expect(listCommentGroups({ filter: 'ignored' })[0].comments[0].follow_ups.map((f) => f.id)).toContain(deep)
  expect(resetReply(follow).ok).toBe(true)
  expect(commentStats().buckets).toMatchObject({ ignored: 1, follow_up: 1 })
  expect(replyDraftTargets()).not.toContain(follow)
  expect(mocks.generate).not.toHaveBeenCalled()
})

it('groups spam and sensitive comments in caution, restores spam to waiting and lets people dismiss either', () => {
  const rootId = root()
  const spam = comment(rootId, 'spam-test', 'root')
  const caution = comment(rootId, 'caution-test', 'root')
  db.prepare("UPDATE incoming_replies SET is_spam=1,status='ignored',spam_score=1 WHERE id=?").run(spam)
  db.prepare("UPDATE incoming_replies SET caution_reason='민감한 질문',status='ignored' WHERE id=?").run(caution)
  expect(commentStats().buckets).toMatchObject({ caution: 2, spam: 0, ignored: 0 })
  expect(resetReply(spam).ok).toBe(true)
  expect(getReply(spam)).toMatchObject({ status: 'new', is_spam: 0, caution_reason: null })
  expect(replyDraftTargets()).toContain(spam)
  expect(ignoreReply(caution).ok).toBe(true)
  expect(commentStats().buckets).toMatchObject({ caution: 0, ignored: 1, reply: 1 })
})

describe('caution classification', () => {
  it.each([
    ['언제 한 번 만나요', '만남 제안'],
    ['근처면 커피 한 잔 해요', '만남 제안'],
    ['카톡 아이디?', '연락처·메신저 요청'],
    ['DM 주세요', '연락처·메신저 요청'],
    ['인스타 아이디 알려줘요', '연락처·메신저 요청'],
    ['번호 좀 알려주세요', '연락처·메신저 요청'],
    ['어디 사세요?', '개인 신상 질문'],
    ['어느 항공사 다니셨어요?', '개인 신상 질문'],
    ['본명이 뭐예요', '개인 신상 질문'],
    ['남의 사진 같은데.', '사진·정체 의심'],
    ['남 사진 퍼온 거 아냐?', '사진·정체 의심'],
    ['이거 사진 도용이죠', '사진·정체 의심'],
    ['AI 같은데', '사진·정체 의심'],
    ['ai로 만든 사진이네', '사진·정체 의심'],
    ['너 봇이지?', '사진·정체 의심'],
    ['가짜 계정 아님?', '사진·정체 의심'],
    ['본인 맞아요?', '사진·정체 의심'],
    ['승무원 맞으세요? 인증해 봐요', '사진·정체 의심'],
    ['업자 같네', '사진·정체 의심'],
    ['디엠 줘', '연락처·메신저 요청'],
    ['카지노 첫충 30% 드려요', '성인·도박·유흥·불법'],
    ['급전 필요하면 연락', '성인·도박·유흥·불법'],
  ])('flags %s', (text, reason) => {
    expect(cautionRule(text)).toBe(reason)
  })

  it.each(['좋은 글이에요', '저도 아아파예요 ㅋㅋ', '그 카페 어디예요?', '좋은 메시지 감사해요', '또 와야지', '사진 너무 예뻐요',
    'AI 같은 거 배우는 중이에요', '로봇 같은 하루였어요', '승무원 아니어도 공감돼요', '남이 사진 찍어준 거예요?',
    '가짜 배고픔 너무 공감', '사진 퍼가도 돼요?', '저도 AI 공부 중',
    // 품앗이·브랜드 홍보는 허용 (2026-11-12 사용자)
    '스하리 3종!! 좋아요 팔로우 리포 완료🫶', '뒷삭 절때 없는 스하리 완! 반하리 부탁해~~',
    '나두 과일 파는데 담에 나한테 사면 진짜 눈 커지게 만들어줄게.(맛없으면 환불보장)\n디엠줘 ^_^',
    '대마도 여행 가고 싶다', '오피스텔 살 때 생각나요', '힘들수록 웃어요'])(
    'does not flag ordinary comment %s', (text) => {
      expect(cautionRule(text)).toBeNull()
    })

  it('marks open comments that a newer rule catches, even after they were scored, and cancels their drafts', async () => {
    const rootId = root()
    const scored = comment(rootId, 'c1', 'root', { text: '남의 사진 같은데.' })
    const fine = comment(rootId, 'c2', 'root', { text: '반가워요' })
    expect(await draftReplyFor(scored, { forceStatus: 'pending' })).toMatchObject({ ok: false, error: expect.stringContaining('정체 의심') })
    db.prepare("UPDATE incoming_replies SET status='drafted' WHERE id=?").run(scored)
    expect(applyCautionRules()).toBe(1)
    expect(getReply(scored)).toMatchObject({ status: 'ignored', caution_reason: '사진·정체 의심' })
    expect(getReply(fine)).toMatchObject({ status: 'new', caution_reason: null })
    expect(applyCautionRules()).toBe(0)
  })

  it('leaves a comment alone once a person cleared its caution', async () => {
    const id = comment(root(), 'c1', 'root', { text: '남의 사진 같은데.' })
    expect(applyCautionRules()).toBe(1)
    db.prepare("UPDATE incoming_replies SET status='ignored' WHERE id=?").run(id)
    expect(markCaution(id, false)).toMatchObject({ ok: true })
    expect(applyCautionRules()).toBe(0)
    expect(getReply(id)).toMatchObject({ status: 'new', caution_reason: null })
    expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: true })
    // 다시 주의로 표시하면 해제 기록은 지운다
    expect(markCaution(id, true)).toMatchObject({ ok: true })
    expect(getReply(id)?.caution_cleared_at).toBeNull()
  })

  it('applies to short texts that the spam rule waves through and keeps it without a model', async () => {
    expect(await scoreSpam('만나요')).toMatchObject({ is_spam: false, caution: '만남 제안' })
    expect(await scoreSpam('카톡 아이디?')).toMatchObject({ score: null, caution: '연락처·메신저 요청' })
    expect(mocks.structured).not.toHaveBeenCalled()
  })

  it('takes a caution verdict from the model for indirect requests', async () => {
    mocks.claude.mockReturnValue(true)
    mocks.structured.mockResolvedValue({ is_spam: false, score: 0.1, reason: '일반 댓글', caution: true, caution_reason: '따로 연락을 원함' })
    expect(await scoreSpam('글 잘 봤어요 따로 얘기 나누고 싶네요')).toEqual({ is_spam: false, score: 0.1, reason: '일반 댓글', caution: '따로 연락을 원함' })
    mocks.structured.mockResolvedValue({ is_spam: false, score: 0.1, reason: '일반 댓글' })
    expect(await scoreSpam('오늘 날씨 좋네요 산책 가고 싶어요')).toMatchObject({ caution: null })
  })

  it('never drafts or publishes a caution comment, and un-flagging returns it to the queue', async () => {
    const rootId = root()
    const id = comment(rootId, 'c1', 'root')
    const draft = await draftReplyFor(id, { forceStatus: 'pending' })
    if (!draft.ok) throw new Error(draft.error)
    expect(approvePost(draft.postId)).toEqual({ ok: true })

    expect(markCaution(id, true)).toMatchObject({ ok: true, message: expect.stringContaining('취소') })
    expect(getReply(id)).toMatchObject({ status: 'ignored', caution_reason: expect.any(String) })
    expect(getPost(draft.postId)?.status).toBe('rejected')
    expect(await draftReplyFor(id, { forceStatus: 'pending' })).toMatchObject({ ok: false, error: expect.stringContaining('주의') })
    expect(saveManualReply(id, 'Human', { draftId: draft.postId, revision: getPost(draft.postId)!.content_revision, text: 'Text c1' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('주의') })
    db.prepare("UPDATE incoming_replies SET status='new' WHERE id=?").run(id)
    expect(await draftPendingReplies()).toEqual([])

    db.prepare("UPDATE incoming_replies SET status='ignored' WHERE id=?").run(id)
    expect(markCaution(id, false)).toMatchObject({ ok: true, message: expect.stringContaining('미확인') })
    expect(getReply(id)).toMatchObject({ status: 'new', caution_reason: null, replied_post_id: null })
  })

  it('refuses to publish a reply whose target became a caution comment', async () => {
    const rootId = root()
    const id = comment(rootId, 'c1', 'root')
    const draft = await draftReplyFor(id, { forceStatus: 'pending' })
    if (!draft.ok) throw new Error(draft.error)
    db.prepare("UPDATE incoming_replies SET caution_reason='만남 제안' WHERE id=?").run(id)
    expect(replyPublishBlockReason(getPost(draft.postId)!)).toContain('신상')
  })
})

describe('reply levels', () => {
  it('answers comments on the post and on my self-threads, and only hearts the rest', () => {
    const rootId = root()
    ownPost(rootId, 'self_thread', 'thread-app', 'root')
    comment(rootId, 'thread-direct', 'root', { owned: true })
    comment(rootId, 'thread-direct-2', 'thread-direct', { owned: true })
    ownPost(rootId, 'reply', 'our-answer', 'c-root')
    const level = (parent: string | null) => replyLevel({ parent_reply_id: parent, root_post_id: rootId })
    expect(level('root')).toBe('comment')
    expect(level(null)).toBe('comment')
    expect(level('thread-app')).toBe('comment')
    expect(level('thread-direct')).toBe('comment')
    expect(level('thread-direct-2')).toBe('comment')
    expect(level('our-answer')).toBe('follow_up')
    comment(rootId, 'peer', 'root')
    expect(level('peer')).toBe('follow_up')
    expect(level('unknown')).toBe('follow_up')
  })

  it('drafts a comment on a self-thread but skips follow-ups without spending the cycle limit', async () => {
    const rootId = root()
    ownPost(rootId, 'self_thread', 'thread-app', 'root', 'My thread text')
    ownPost(rootId, 'reply', 'our-answer', 'old')
    comment(rootId, 'old', 'root')
    db.prepare("UPDATE incoming_replies SET status='responded' WHERE threads_reply_id='old'").run()
    // Older than the self-thread comment, so the cycle would reach it first.
    comment(rootId, 'follow', 'our-answer')
    db.prepare("UPDATE incoming_replies SET timestamp=strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute') WHERE threads_reply_id='follow'").run()
    const onThread = comment(rootId, 'on-thread', 'thread-app')
    const results = await draftPendingReplies(1)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ ok: true })
    expect(getReply(onThread)?.status).toBe('drafted')
    expect(mocks.generate.mock.calls[0][0].history).toEqual([{ from: 'me', text: 'My thread text' }])
  })
  it('reads Threads "+0000" timestamps as recent, so fresh comments are still drafted', async () => {
    const rootId = root()
    const id = comment(rootId, 'c1', 'root')
    db.prepare("UPDATE incoming_replies SET timestamp=strftime('%Y-%m-%dT%H:%M:%S+0000','now','-1 hour') WHERE id=?").run(id)
    expect(await draftPendingReplies(1)).toMatchObject([{ ok: true }])
    expect(getReply(id)?.status).toBe('drafted')
  })
})

describe('grouped comment view', () => {
  function seed() {
    const a = root('root-a')
    const b = root('root-b')
    ownPost(a, 'self_thread', 'a-thread', 'root-a', 'A self-thread')
    const first = comment(a, 'a1', 'root-a', { at: '2026-01-01T01:00:00Z', author: 'alice' })
    ownPost(a, 'reply', 'a1-answer', 'a1', 'Our answer')
    db.prepare("UPDATE incoming_replies SET status='responded' WHERE id=?").run(first)
    comment(a, 'a1-answer', 'a1', { owned: true, at: '2026-01-01T02:00:00Z' })
    const follow = comment(a, 'a1-f1', 'a1-answer', { at: '2026-01-01T03:00:00Z', author: 'alice' })
    const peer = comment(a, 'a1-peer', 'a1', { at: '2026-01-01T03:30:00Z', author: 'bob' })
    const deep = comment(a, 'a1-deep', 'a1-f1', { at: '2026-01-01T04:00:00Z', author: 'carol' })
    const onThread = comment(a, 'a2', 'a-thread', { at: '2026-01-01T05:00:00Z' })
    const caution = comment(b, 'b1', 'root-b', { at: '2026-01-02T00:00:00Z', text: '어디 사세요?' })
    db.prepare("UPDATE incoming_replies SET caution_reason='개인 신상 질문', status='ignored' WHERE id=?").run(caution)
    return { a, b, first, follow, peer, deep, onThread, caution }
  }

  it('groups by post, newest activity first, with follow-ups under the comment they belong to', () => {
    const ids = seed()
    const groups = listCommentGroups()
    expect(groups.map(g => g.rootPostId)).toEqual([ids.b, ids.a])
    const a = groups[1]
    expect(a.rootPermalink).toBe('https://threads.example/root-a')
    expect(a.comments.map(c => c.id)).toEqual([ids.onThread, ids.first])
    const [onThread, first] = a.comments
    expect(onThread).toMatchObject({ level: 'comment', self_thread_text: 'A self-thread', follow_ups: [] })
    expect(first).toMatchObject({ level: 'comment', self_thread_text: null, owned_answer_text: 'Text a1-answer' })
    expect(first.follow_ups.map(f => [f.id, f.reply_to])).toEqual([[ids.follow, 'me'], [ids.peer, 'alice'], [ids.deep, 'alice']])
    expect(first.follow_ups.every(f => f.level === 'follow_up')).toBe(true)
    // 내 답글도 한 단계 — 내 답글에 단 말은 대대댓글, 그 밑은 한 단계 더
    expect(first.follow_ups.map(f => f.depth)).toEqual([3, 2, 4])
    expect([onThread.depth, first.depth]).toEqual([1, 1])
    expect(a.counts).toEqual({ total: 5, replyWaiting: 1, drafted: 0, caution: 0, blank: 0, declined: 0, skipped: 0 })
    expect(groups[0].counts).toMatchObject({ total: 1, caution: 1 })
    expect([a.draftTargets, groups[0].draftTargets]).toEqual([[ids.onThread], []])
  })

  it('filters by the same buckets that add up to the total', () => {
    const ids = seed()
    const shown = (filter: Parameters<typeof listCommentGroups>[0]) => listCommentGroups(filter).flatMap(g => g.comments.map(c => c.id))
    expect(shown({ filter: 'caution' })).toEqual([ids.caution])
    expect(shown({ filter: 'reply' })).toEqual([ids.onThread])
    expect(shown({ filter: 'responded' })).toEqual([ids.first])
    // 대댓글은 그 댓글 밑에서 보인다
    expect(shown({ filter: 'follow_up' })).toEqual([ids.first])
    expect(shown({ filter: 'drafted' })).toEqual([])
    // 필터로 줄어도 글 머리의 수는 그 글 전체 기준이다
    expect(listCommentGroups({ filter: 'reply' })[0].counts).toMatchObject({ total: 5, replyWaiting: 1 })
    expect(listCommentGroups({ filter: 'caution' }).flatMap(g => g.draftTargets)).toEqual([])
    expect(replyDraftTargets()).toEqual([ids.onThread])
    expect(shown({ replyId: ids.deep })).toEqual([ids.first])
  })

  it('counts replies, hearts and cautions across levels', () => {
    seed()
    const stats = commentStats()
    expect(Object.values(stats.buckets).reduce((a, b) => a + b, 0)).toBe(stats.total)
    expect(stats).toEqual({
      replyWaiting: 1, drafted: 0, caution: 1, responded: 1, total: 6,
      buckets: { reply: 1, drafted: 0, blank: 0, follow_up: 3, caution: 1, spam: 0, responded: 1, declined: 0, ignored: 0, skipped: 0 },
    })
  })

  it('does not reply to a comment without text', () => {
    const rootId = root()
    comment(rootId, 'blank', 'root', { text: '' })
    comment(rootId, 'blank-follow', 'blank', { text: '  ' })
    comment(rootId, 'real', 'root')
    expect(commentStats()).toMatchObject({ replyWaiting: 1, total: 3, buckets: { blank: 2, reply: 1, follow_up: 0 } })
    expect(listCommentGroups()[0].counts).toMatchObject({ total: 3, blank: 2 })
    const blank = Number((db.prepare("SELECT id FROM incoming_replies WHERE threads_reply_id='blank'").get() as { id: number }).id)
    expect(saveManualReply(blank, 'Human', { draftId: null, revision: null, text: '' })).toMatchObject({ ok: false, error: expect.stringContaining('본문 없는') })
    expect(listCommentGroups({ filter: 'reply' }).flatMap(g => g.comments.map(c => c.threads_reply_id))).toEqual(['real'])
    expect(listCommentGroups({ filter: 'blank' }).flatMap(g => g.comments.map(c => c.threads_reply_id))).toEqual(['blank'])
  })
})

describe('automatic drafting after a check', () => {
  it('drafts every new comment in one check, oldest first, and approves them for the paced queue', async () => {
    const { AUTO_DRAFT_SAFETY_CAP } = await import('@/lib/reply-settings')
    mocks.claude.mockReturnValue(true)
    const rootId = root()
    // 최근 댓글 판정은 SQLite 의 실제 시각을 본다 — 한 시간 전부터 1분 간격으로 달렸다고 둔다
    const ids = Array.from({ length: 24 }, (_, i) => {
      const id = comment(rootId, `c${i}`, 'root', { text: `댓글 ${i} 오늘 글 잘 봤어요` })
      db.prepare(`UPDATE incoming_replies SET timestamp=strftime('%Y-%m-%dT%H:%M:%S+0000','now','-${60 - i} minutes') WHERE id=?`).run(id)
      return id
    })
    const results = await draftPendingReplies(AUTO_DRAFT_SAFETY_CAP, { autoPublish: true })
    expect(results).toHaveLength(24)
    expect(results.every((r) => r.ok)).toBe(true)
    const drafts = db.prepare(`SELECT p.status, i.id AS replyId FROM posts p JOIN incoming_replies i ON i.replied_post_id=p.id
      WHERE p.type='reply' ORDER BY p.id`).all() as { status: string; replyId: number }[]
    // 오래된 댓글 순서대로 만들고, 게시 대기열이 이 순서로 하나씩 간격을 두고 올린다
    expect(drafts.map((d) => d.replyId)).toEqual(ids)
    expect(drafts.every((d) => d.status === 'approved')).toBe(true)
  })
})

describe('drafting on request', () => {
  const TEXT = '오늘 글 너무 좋았어요 저도 비슷한 경험이 있어서 공감했어요'
  function unscored(rootId: number, id: string, opts: { at?: string } = {}) {
    const rowId = comment(rootId, id, 'root', { text: TEXT, ...opts })
    db.prepare('UPDATE incoming_replies SET spam_score=NULL WHERE id=?').run(rowId)
    return rowId
  }
  const verdict = (v: { is_spam?: boolean; caution?: boolean }) => ({
    is_spam: v.is_spam ?? false, score: v.is_spam ? 0.9 : 0.1, reason: v.is_spam ? '광고' : '일반 댓글',
    caution: v.caution ?? false, caution_reason: v.caution ? '따로 연락을 원함' : '',
  })

  beforeEach(() => mocks.claude.mockReturnValue(true))

  it('checks an unscored comment first and drafts only when it is clean', async () => {
    const id = unscored(root(), 'c1')
    mocks.structured.mockResolvedValue(verdict({}))
    const r = await draftRequestedReply(id)
    expect(r).toMatchObject({ ok: true })
    expect(getReply(id)).toMatchObject({ status: 'drafted', spam_score: 0.1 })
    expect(getPost(r.ok ? r.postId : 0)?.status).toBe('pending')
    expect(mocks.structured).toHaveBeenCalledTimes(1)
  })

  it('does not draft when the check finds a caution or spam comment', async () => {
    const rootId = root()
    const caution = unscored(rootId, 'c1')
    const spam = unscored(rootId, 'c2')
    mocks.structured.mockResolvedValueOnce(verdict({ caution: true })).mockResolvedValueOnce(verdict({ is_spam: true }))
    expect(await draftRequestedReply(caution)).toMatchObject({ ok: false, flagged: 'caution' })
    expect(await draftRequestedReply(spam)).toMatchObject({ ok: false, flagged: 'spam' })
    expect(getReply(caution)).toMatchObject({ status: 'ignored', caution_reason: '따로 연락을 원함', replied_post_id: null })
    expect(getReply(spam)).toMatchObject({ is_spam: 1, replied_post_id: null })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('does not draft when the check fails, leaving the comment unscored', async () => {
    const id = unscored(root(), 'c1')
    mocks.structured.mockRejectedValue(new Error('overloaded'))
    expect(await draftRequestedReply(id)).toMatchObject({ ok: false, error: expect.stringContaining('판정하지 못해') })
    expect(getReply(id)).toMatchObject({ status: 'new', spam_score: null })
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('keeps comments the AI chose not to answer apart from ones a person dismissed', async () => {
    const rootId = root()
    const byAi = comment(rootId, 'c1', 'root', { text: TEXT })
    const byMe = comment(rootId, 'c2', 'root', { text: TEXT })
    mocks.generate.mockResolvedValueOnce({ ok: true, skip: true, reason: '이모지만 단 짧은 반응' })
    expect(await draftRequestedReply(byAi)).toMatchObject({ ok: false, skipped: true })
    expect(ignoreReply(byMe).ok).toBe(true)
    expect(getReply(byAi)).toMatchObject({ status: 'ignored', skip_reason: '이모지만 단 짧은 반응' })
    const shown = (filter: 'ignored' | 'skipped') => listCommentGroups({ filter }).flatMap(g => g.comments.map(c => c.id))
    expect([shown('skipped'), shown('ignored')]).toEqual([[byAi], [byMe]])
    expect(commentStats().buckets).toMatchObject({ skipped: 1, ignored: 1 })
    // 되돌리면 이유도 지운다 — 다시 사람이 응답 안 함을 고르면 그쪽 칸으로 간다
    expect(resetReply(byAi).ok).toBe(true)
    expect(getReply(byAi)).toMatchObject({ status: 'new', skip_reason: null })
    expect(ignoreReply(byAi).ok).toBe(true)
    expect(shown('ignored').sort()).toEqual([byAi, byMe].sort())
  })

  it('skips the check for a scored comment and still drafts an older one', async () => {
    const id = comment(root(), 'c1', 'root', { text: TEXT, at: '2020-01-01T00:00:00Z' })
    expect(await draftRequestedReply(id)).toMatchObject({ ok: true })
    expect(mocks.structured).not.toHaveBeenCalled()
  })
})

describe('how often each person has commented', () => {
  it('counts every comment a person left on any of my posts, and marks a first-timer', () => {
    const a = root('root-a')
    const b = root('root-b')
    comment(a, 'a1', 'root-a', { author: 'regular' })
    comment(b, 'b1', 'root-b', { author: 'regular' })
    comment(b, 'b1-f', 'b1', { author: 'regular' })
    comment(b, 'b2', 'root-b', { author: 'newcomer' })
    comment(b, 'gone', 'root-b', { author: 'newcomer' })
    db.prepare("UPDATE incoming_replies SET gone_at='2026-01-01T00:00:00Z' WHERE threads_reply_id='gone'").run()
    comment(b, 'mine', 'root-b', { owned: true, author: 'me' })
    const all = listCommentGroups().flatMap(g => g.comments.flatMap(c => [c, ...c.follow_ups]))
    const by = (id: string) => all.find(c => c.threads_reply_id === id)?.author_comments
    expect([by('a1'), by('b1'), by('b1-f'), by('b2')]).toEqual([3, 3, 3, 1])
  })
})

it('finds a caution comment on an old post when filtering, even beyond the 20 latest posts (2026-11-18)', () => {
  const old = root('old-post')
  const id = comment(old, 'old-ai', null, { text: 'Ai 극혐', at: '2026-01-01T00:00:00Z' })
  db.prepare("UPDATE incoming_replies SET caution_reason='사진·정체 의심', status='ignored' WHERE id=?").run(id)
  for (let i = 0; i < 21; i++) comment(root(`new-${i}`), `new-${i}`, null, { at: `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00Z` })
  expect(commentStats().caution).toBe(1)
  // 필터 없는 전체 보기는 최근 20개 글만
  expect(listCommentGroups().some((g) => g.rootPostId === old)).toBe(false)
  expect(listCommentGroups({ filter: 'caution' }).flatMap((g) => g.comments.map((c) => c.id))).toEqual([id])
})

describe('one more turn after asking back (2026-11-19)', () => {
  const level = (id: number) => replyLevel(getReply(id)!)
  it('answers the same person once when they reply to my question, and stops there', () => {
    const rootId = root('ask-root')
    const first = comment(rootId, 'c1', 'ask-root', { author: 'mina', text: '나도 그 카페 좋아해 분위기 최고더라' })
    ownPost(rootId, 'reply', 'my-ask', 'c1', '오 진짜? 거기서 뭐 마셔?')
    db.prepare("UPDATE posts SET asks_back=1 WHERE threads_media_id='my-ask'").run()
    const theirAnswer = comment(rootId, 'c2', 'my-ask', { author: 'mina', text: '난 항상 바닐라라떼!' })
    const stranger = comment(rootId, 'c3', 'my-ask', { author: 'other', text: '저도 궁금해요' })
    expect(level(first)).toBe('comment')
    expect(level(theirAnswer)).toBe('answer')
    // 다른 사람이 끼어든 것은 대댓글 그대로
    expect(level(stranger)).toBe('follow_up')
    // 내 마무리 답글에 또 달린 것은 다시 대댓글 — 왕복은 두 번에서 끝난다
    ownPost(rootId, 'reply', 'my-close', 'c2', '바닐라라떼 인정ㅎㅎ')
    db.prepare("UPDATE posts SET asks_back=1 WHERE threads_media_id='my-close'").run()
    expect(level(comment(rootId, 'c4', 'my-close', { author: 'mina', text: '다음에 같이 가자' }))).toBe('follow_up')
    // 화면에서는 댓글 밑에 붙고, 답글 대기로 센다
    const group = listCommentGroups().find((g) => g.rootPostId === rootId)!
    expect(group.comments.map((c) => c.id)).toEqual([first])
    expect(group.comments[0].follow_ups.find((f) => f.id === theirAnswer)?.level).toBe('answer')
    expect(group.draftTargets).toContain(theirAnswer)
  })

  it('does not treat a follow-up as an answer when my reply did not ask', () => {
    const rootId = root('plain-root')
    comment(rootId, 'p1', 'plain-root', { author: 'mina' })
    ownPost(rootId, 'reply', 'my-plain', 'p1', '고마워ㅎㅎ')
    expect(level(comment(rootId, 'p2', 'my-plain', { author: 'mina', text: '응응' }))).toBe('follow_up')
  })

  it('asks back about one substantive comment in three, never on sharari greetings, and closes after an answer', () => {
    const turns = (text: string, r: number) => replyTurn('comment', text, [], () => r)
    expect(turns('나도 그 카페 좋아해 분위기 최고더라', 0.1)).toBe('ask')
    expect(turns('나도 그 카페 좋아해 분위기 최고더라', 0.5)).toBeUndefined()
    expect(turns('스하리 하고 가요 반가워요 자주 봐요', 0.1)).toBeUndefined()
    expect(turns('스와리 완료 ㅎㅎ 자주 소통해요', 0.1)).toBeUndefined()
    expect(turns('ㅋㅋㅋ 귀엽다', 0.1)).toBeUndefined()
    expect(replyTurn('comment', '나도 그 카페 좋아해 분위기 최고더라', [{ from: 'me' }], () => 0.1)).toBeUndefined()
    expect(replyTurn('answer', '난 항상 바닐라라떼!', [{ from: 'me' }], () => 0.9)).toBe('close')
    expect(replyTurn('follow_up', '난 항상 바닐라라떼!', [], () => 0.1)).toBeUndefined()
  })
})
