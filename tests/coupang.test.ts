import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './setup'

const mocks = vi.hoisted(() => ({ structured: vi.fn(), requestPublish: vi.fn(() => ({ ahead: 0 })) }))
vi.mock('@/lib/clients/claude', () => ({
  isClaudeConfigured: () => true,
  generateStructured: mocks.structured,
  withRetry: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/services/background-work', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/background-work')>()),
  requestPublish: mocks.requestPublish,
}))
vi.mock('@/lib/activity-log', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
// 후킹 이미지(hook-image.ts)가 가져오는 이미지 편집 준비 — 이 파일의 상품에는 사진이 없어 부르지 않는다
vi.mock('@/lib/media/image-prep', () => ({ prepareForImageEdit: async () => { throw new Error('이미지 편집은 이 테스트에서 부르지 않는다') } }))

const { coupangShare, planToday } = await import('@/lib/scheduler/planner')
const { setSettings } = await import('@/lib/settings')
const { ANGLE_SHARE, COUPANG_ANGLES, COUPANG_HOOKS, COUPANG_HOOK_KEYS, blockedTitle, candidatePhotos, coupangTextProblems, eligible, emojiCount, pickAngle, pickCoupangProduct, pickFormat, pickHook, popularity, priceBand } = await import('@/lib/coupang/picker')
const sharp = (await import('sharp')).default
const posts = await import('@/lib/coupang/posts')
const report = await import('@/lib/coupang/report')
const { createDraft } = await import('@/lib/services/composer')
const { getPost } = await import('@/lib/services/queue')
import type { CoupangClient, CoupangProduct } from '@/lib/coupang/partners'

// Open API 키 (2026-12-03~) — 테스트는 가짜 창구를 꽂으니 진짜 요청은 나가지 않는다
const savedKeys = { access: process.env.COUPANG_ACCESS_KEY, secret: process.env.COUPANG_SECRET_KEY }
beforeEach(() => {
  process.env.COUPANG_ACCESS_KEY = 'synthetic-access'
  process.env.COUPANG_SECRET_KEY = 'synthetic-secret'
  mocks.structured.mockReset()
  mocks.requestPublish.mockClear()
})
afterEach(() => {
  posts.setCoupangClientFactory(null)
  process.env.COUPANG_ACCESS_KEY = savedKeys.access
  process.env.COUPANG_SECRET_KEY = savedKeys.secret
})

const product = (id: number, over: Partial<CoupangProduct> = {}): CoupangProduct => ({
  productId: id, itemId: id * 10, vendorItemId: id * 100, title: `상품 ${id} 냉동 소곱창 구이, 300g, 2개`,
  salesPrice: 19_900, ratingAverage: 4.8, ratingCount: 2_000, valid: true, badges: ['ROCKET_MERCHANT'], ...over,
})

function fakeClient(found: CoupangProduct[]): CoupangClient & { searched: string[]; issued: number[]; subIds: (string | undefined)[] } {
  const client = {
    searched: [] as string[],
    issued: [] as number[],
    subIds: [] as (string | undefined)[],
    async search(keyword: string) { client.searched.push(keyword); return found },
    async issue(p: CoupangProduct, opts?: { subId?: string }) { client.issued.push(p.productId); client.subIds.push(opts?.subId); return `https://link.coupang.com/a/x${p.productId}` },
    async close() {},
  }
  return client
}

/** 글쓰기 응답 — 해요체 (2026-12-13 대개편: 반말 금지), 후킹 이미지 구상까지 */
const POST_TEXT = '아기 재우고 맥주 한 캔 따는 게 낙인 분 저만 아니죠 🍺\n그래서 데우기만 하면 되는 소곱창 하나 찾아 놨어요\n다들 야식 뭐 드세요? 링크는 댓글에 👇'
const written = (pick = 0, over: Record<string, unknown> = {}) => ({
  picks: [pick], names: ['소곱창 모둠구이'], downsides: ['2인분이라 넉넉하진 않아요'], reason: '리뷰가 많고 지금 필요한 물건', text: POST_TEXT,
  image_concept: '밤 거실 낮은 조명 아래 막 데운 소곱창이 철판 위에서 김을 낸다. 포장은 옆에 그대로 둔다.', image_caption: '아기 재우고 한 잔', ...over,
})

/** AI 응답: 검색어 계획 → 고르기·글쓰기 */
function aiAnswers(pick = 0) {
  mocks.structured.mockImplementation(async (_prompt: string, _schema: unknown, _zod: unknown, opts: { toolName?: string }) =>
    opts.toolName === 'coupang_keywords'
      ? { keywords: [{ keyword: '냉동 곱창', why: '야식' }, { keyword: '마른안주', why: '연말' }, { keyword: '감바스 밀키트', why: '주말' }, { keyword: '냉동 족발', why: '야식' }] }
      : written(pick))
}

describe('daily plan', () => {
  const minuteOf = (iso: string) => {
    const d = new Date(new Date(iso).getTime() + 9 * 3_600_000)
    return d.getUTCHours() * 60 + d.getUTCMinutes()
  }
  const plan = () => (db.prepare("SELECT kind, scheduled_at FROM posts WHERE type='post' ORDER BY scheduled_at").all() as { kind: string | null; scheduled_at: string }[])
    .map((r) => ({ kind: r.kind, minute: minuteOf(r.scheduled_at) }))

  it('spreads ten coupang posts evenly from 07:00 to 24:00 between the normal posts (2026-12-14)', async () => {
    // 사용자: "점심이랑 저녁에 몰려 있다, 아침 7시부터 밤 12시까지 골고루". 하루 글 수는 일상글 수, 쿠팡글은 따로 (feed-cap.ts)
    for (let day = 0; day < 20; day++) {
      db.exec('DELETE FROM posts')
      vi.setSystemTime(new Date(Date.parse('2026-01-14T15:05:00Z') - day * 86_400_000))
      setSettings({ posts_per_day_min: 2, posts_per_day_max: 2, active_hours_start: 7, active_hours_end: 24, min_gap_minutes: 60,
        coupang_every_days: 1, coupang_count: 10, evening_slot: true, last_planned_date: '' })
      await planToday()
      const rows = plan()
      expect(rows).toHaveLength(12)
      expect(rows.filter((r) => r.kind === null)).toHaveLength(2)
      const coupang = rows.filter((r) => r.kind === 'coupang').map((r) => r.minute)
      expect(coupang).toHaveLength(10)
      // 아침부터 밤까지 — 첫 쿠팡글은 10시 전, 마지막은 21:30 뒤, 쿠팡글 사이가 6시간 넘게 비지 않고 3시간에 셋 넘게 몰리지 않는다
      expect(coupang[0]).toBeLessThan(10 * 60)
      expect(coupang.at(-1)!).toBeGreaterThan(21 * 60 + 30)
      for (let i = 1; i < coupang.length; i++) expect(coupang[i] - coupang[i - 1]).toBeLessThanOrEqual(6 * 60)
      for (let from = 7 * 60; from < 24 * 60; from += 60) expect(coupang.filter((m) => m >= from && m < from + 180).length).toBeLessThanOrEqual(3)
      const minutes = rows.map((r) => r.minute)
      for (let i = 1; i < minutes.length; i++) expect(minutes[i] - minutes[i - 1]).toBeGreaterThanOrEqual(60)
    }
  })

  it('keeps room for normal posts when the plan starts late — not all coupang (2026-12-14)', async () => {
    // 19:49 KST 에 켰더니 남은 네 자리가 모두 쿠팡글이었다
    vi.setSystemTime(new Date('2026-01-15T10:49:00Z'))
    setSettings({ posts_per_day_min: 2, posts_per_day_max: 2, active_hours_start: 7, active_hours_end: 24, min_gap_minutes: 60,
      coupang_every_days: 1, coupang_count: 10, evening_slot: true, last_planned_date: '' })
    await planToday()
    const rows = plan()
    expect(rows.filter((r) => r.kind === null)).toHaveLength(2)
    expect(rows.filter((r) => r.kind === 'coupang').length).toBeGreaterThanOrEqual(1)
  })

  describe('coupang share', () => {
    const dayStart = Date.parse('2026-01-14T15:00:00Z')
    const share = (everyDays: number, count: number, max = 4, todayCoupang = 0) =>
      coupangShare({ everyDays, count, dayStart, todayCoupang, max })
    const past = (daysAgo: number, kind: string | null, status = 'published') => {
      const at = new Date(dayStart - daysAgo * 86_400_000 + 12 * 3_600_000).toISOString()
      db.prepare("INSERT INTO posts(type,status,text,kind,published_at) VALUES ('post',?,'지난 글',?,?)").run(status, kind, at)
    }
    /** days 일 동안 매일 계획을 세운 것처럼 하루씩 놓아 보고, 날마다 놓은 쿠팡글 수를 돌려준다 */
    const simulate = (everyDays: number, count: number, days: number, max = 4) => {
      const out: number[] = []
      for (let d = 0; d < days; d++) {
        const start = dayStart + d * 86_400_000
        const n = coupangShare({ everyDays, count, dayStart: start, todayCoupang: 0, max })
        for (let i = 0; i < n; i++) {
          db.prepare("INSERT INTO posts(type,status,text,kind,published_at) VALUES ('post','published','쿠팡','coupang',?)")
            .run(new Date(start + (12 + i) * 3_600_000).toISOString())
        }
        out.push(n)
      }
      return out
    }

    it('spreads M posts evenly over N days', () => {
      expect(simulate(1, 1, 4)).toEqual([1, 1, 1, 1])
      db.exec('DELETE FROM posts')
      expect(simulate(2, 1, 6)).toEqual([1, 0, 1, 0, 1, 0])
      db.exec('DELETE FROM posts')
      expect(simulate(3, 3, 4)).toEqual([1, 1, 1, 1])
      db.exec('DELETE FROM posts')
      expect(simulate(2, 3, 4)).toEqual([2, 1, 2, 1])
      db.exec('DELETE FROM posts')
      expect(simulate(1, 2, 3)).toEqual([2, 2, 2])
      db.exec('DELETE FROM posts')
      const week = simulate(7, 3, 14)
      expect(week.slice(0, 7)).toEqual([1, 0, 1, 0, 1, 0, 0])
      // 어느 7일을 잘라 봐도 3개를 넘지 않는다
      for (let i = 0; i + 7 <= week.length; i++) expect(week.slice(i, i + 7).reduce((a, b) => a + b)).toBeLessThanOrEqual(3)
    })

    it('raises the count from the next plan without making up for the past', () => {
      // 일주일 내내 쿠팡글이 없었어도 1일에 1개로 바꾸면 하루 1개만
      for (let d = 1; d <= 6; d++) past(d, null)
      expect(share(1, 1)).toBe(1)
      expect(share(2, 3)).toBe(2)
    })

    it('keeps the new spacing after lowering the count', () => {
      // 어제 2개 올린 뒤 3일에 1개로 내리면 오늘·내일은 쉬고 사흘째에 1개
      past(1, 'coupang'); past(1, 'coupang')
      expect(share(3, 1)).toBe(0)
      db.exec('DELETE FROM posts')
      past(2, 'coupang')
      expect(share(3, 1)).toBe(0)
      db.exec('DELETE FROM posts')
      past(3, 'coupang')
      expect(share(3, 1)).toBe(1)
    })

    it('counts coupang posts already set for today, ignores rejected ones and caps at the open slots', () => {
      expect(share(1, 2, 4, 1)).toBe(1)
      expect(share(1, 3, 2)).toBe(2)
      past(1, 'coupang', 'rejected')
      expect(share(2, 1)).toBe(1)
      expect(share(0, 1)).toBe(0)
      expect(share(1, 1, 0)).toBe(0)
    })
  })

  it('does nothing for coupang when switched off', async () => {
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 3, posts_per_day_max: 3, active_hours_start: 8, active_hours_end: 23, min_gap_minutes: 60, coupang_every_days: 0, last_planned_date: '' })
    await planToday()
    expect(plan().map((r) => r.kind)).toEqual([null, null, null])
  })

})

describe('picking a product', () => {
  it('drops sold-out, adult, little-reviewed, low-rated, out-of-range and health products', () => {
    const none = new Set<number>()
    expect(eligible(product(1), none)).toBe(true)
    expect(eligible(product(2, { isSoldOut: true }), none)).toBe(false)
    expect(eligible(product(3, { isAdult: true }), none)).toBe(false)
    expect(eligible(product(4, { ratingCount: 20 }), none)).toBe(false)
    expect(eligible(product(5, { ratingAverage: 3.9 }), none)).toBe(false)
    expect(eligible(product(6, { salesPrice: 990_000 }), none)).toBe(false)
    expect(eligible(product(7, { title: '종합 비타민 영양제 90정' }), none)).toBe(false)
    expect(eligible(product(8), new Set([8]))).toBe(false)
    // 육아 가전이 10만원대라 20만원까지 (2026-12-13)
    expect(eligible(product(9, { title: '젖병소독기 UV 건조', salesPrice: 189_000 }), none)).toBe(true)
  })

  it('leaves out clothing and everyday household goods by title, but keeps beer snacks and pull-up diapers (2026-12-13)', () => {
    // 사용자: 의외로 의류는 잘 안 본다, 일반 생활용품은 정말 특이하지 않으면 어렵다
    for (const title of ['여성 골지 니트 가디건', '아기 내복 상하 세트', '드럼용 액체 세제 3L', '3겹 화장지 30롤', '자동 장우산', '참이슬 소주 360ml', '면 팬티 3매']) {
      expect(blockedTitle(title), title).toBe(true)
    }
    // '안주' 가 붙으면 술 이름은 안주를 꾸미는 말이고, 팬티형 기저귀는 기저귀다
    for (const title of ['맥주 안주 모둠 세트 노가리 먹태', '소주 안주 냉동 닭발', '하기스 네이처메이드 팬티형 기저귀 4단계', '기저귀 팬츠 대형 52매', '아기 우주복 건조대', '신생아 짱구 베개', '유아 세제 2.5L']) {
      expect(blockedTitle(title), title).toBe(false)
    }
  })

  it('skips fashion and household categories unless the title is a baby item', () => {
    const none = new Set<number>()
    expect(eligible(product(1, { title: '스텐 밀폐 용기 5종', categoryName: '생활용품' }), none)).toBe(false)
    expect(eligible(product(2, { title: '데일리 크로스백', categoryName: '패션잡화' }), none)).toBe(false)
    // 아기 칫솔처럼 육아용품이 '생활용품' 으로 올 때가 있다
    expect(eligible(product(3, { title: '유아 실리콘 칫솔 3개', categoryName: '생활용품' }), none)).toBe(true)
    expect(eligible(product(4, { categoryName: '식품' }), none)).toBe(true)
  })

  it('ranks by how much it sold', () => {
    expect(popularity(product(1, { ratingCount: 30_000 }))).toBeGreaterThan(popularity(product(2, { ratingCount: 300 })))
  })

  it('splits the directions by share — baby 3, food 2, snack 2, chef 2, deal 1 of every 10 (2026-12-13)', () => {
    expect(COUPANG_ANGLES).toEqual(['baby', 'food', 'snack', 'chef', 'deal'])
    expect(ANGLE_SHARE).toEqual({ baby: 3, food: 2, snack: 2, chef: 2, deal: 1 })
    // 기록이 없으면 몫이 가장 큰 육아부터
    expect(pickAngle({ angles: [] })).toBe('baby')
    const angles: string[] = []
    for (let i = 0; i < 30; i++) angles.unshift(pickAngle({ angles }))
    // 어느 연속 10개를 잘라도 정확히 3:2:2:2:1
    for (let start = 0; start + 10 <= angles.length; start++) {
      const run = angles.slice(start, start + 10)
      for (const a of COUPANG_ANGLES) expect(run.filter((x) => x === a).length, `${start} ${a}`).toBe(ANGLE_SHARE[a])
    }
    // 예전 방향(daily·fashion)이 남은 기록은 어느 방향의 몫도 채우지 않는다
    expect(pickAngle({ angles: ['fashion', 'daily', 'fashion'] })).toBe('baby')
  })

  it('shows the AI the best sellers first and links the one it chose', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1, { ratingCount: 150 }), product(2, { ratingCount: 40_000 }), product(3, { isSoldOut: true })])
    const pick = await pickCoupangProduct(client, { angle: 'snack' })
    expect(pick.product.productId).toBe(2)
    expect(pick.url).toBe('https://link.coupang.com/a/x2')
    expect(client.issued).toEqual([2])
    const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
    const writePrompt = write[0] as string
    expect(writePrompt).not.toContain('상품 3')
    expect(writePrompt).toContain('써봤는데')
    expect(writePrompt).toContain('## 지금 상황')
    expect(writePrompt).toContain('이번 글은 술안주다')
    // 2026-12-18 사용자: 광고 티 나는 쿠팡글이 묻혔다 — 일상글처럼, 상품은 끝에 한 번만. 말투는 해요체, 반말 금지
    expect(write[3].system).toContain('일상글처럼 읽혀야 한다')
    expect(write[3].system).toContain('반말 금지')
    expect(writePrompt).toContain('"장바구니", "로켓배송"')
  })

  it('rotates the opening hook and avoids the last two hooks', () => {
    // 2026-12-13 대개편: 딸아빠 순간·비교표 아빠를 넣었다. 2026-12-14: 추천·비추 대상(fit)을 넣고 선물 시기 훅을 뺐다
    expect(COUPANG_HOOK_KEYS).toEqual(['relate', 'dad', 'spec', 'fact', 'confess', 'fit', 'versus'])
    const picked = new Set(Array.from({ length: 21 }, (_, i) => pickHook([], () => i / 21)))
    expect([...picked].sort()).toEqual(['confess', 'dad', 'fact', 'fit', 'relate', 'spec', 'versus'])
    for (let i = 0; i < 20; i++) expect(['relate', 'fact']).not.toContain(pickHook(['relate', 'fact', 'versus'], () => i / 20))
  })

  it('flags stock-phrase, banmal and question-less posts for one rewrite', () => {
    expect(coupangTextProblems('새벽 수유하고 나면 손목부터 시큰한 분 저만 아니죠 🍼\n수유쿠션 하나 찾아 놨어요\n다들 새벽엔 어떻게 버티세요? 링크는 댓글에 👇')).toEqual([])
    // 이모지 없이도 된다 — 일상글처럼 (2026-12-18). 질문 다음 줄에 링크 안내가 와도 된다
    expect(coupangTextProblems('새벽 수유하고 나면 손목부터 시큰해요\n다들 새벽엔 어떻게 버티세요?\n링크는 댓글에 남겨 뒀어요')).toEqual([])
    const problems = coupangTextProblems('기저귀 있으면 좋겠다 싶어서 찾아봄 🍼\n밴드형 기저귀 👶\n링크는 댓글에 둘게요 👇')
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('있으면 좋겠다')
    expect(problems[1]).toContain('질문')
    // 2026-12-13 대개편: 다정한 딸아빠 해요체 — 반말 문장은 고쳐 쓰게 한다
    const banmal = coupangTextProblems('새벽 수유하고 나면 손목부터 시큰해 🍼\n수유쿠션 하나 찾아 놨어 🥹\n다들 뭐 써요? 링크는 댓글에 👇')
    expect(banmal).toHaveLength(1)
    expect(banmal[0]).toContain('해요체')
  })

  it('tells the writer which hook to open with, bans stock phrases, and shows recent openers to avoid', async () => {
    const old = createDraft({ type: 'post', text: '11월 들어서 아침에 목이 칼칼함\n둘째 줄', media_type: 'TEXT' }, { forceStatus: 'approved' })
    if (!old.ok) throw new Error(old.error)
    db.prepare("INSERT INTO coupang_posts(post_id, keyword, angle, hook, title) VALUES (?, '가습기', 'baby', 'relate', '미니 가습기')").run(old.id)
    aiAnswers(0)
    const pick = await pickCoupangProduct(fakeClient([product(1)]), { keyword: '곱창', angle: 'food' })
    const prompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    expect(prompt).toContain(`첫 줄 (${COUPANG_HOOKS[pick.hook].label})`)
    expect(prompt).toContain('셋째 줄 이후')
    expect(prompt).toContain('있으면 좋겠다 싶어서 찾아봄')
    expect(prompt).toContain('- 11월 들어서 아침에 목이 칼칼함')
    expect(pick.hook).not.toBe('relate')
  })

  it('counts emoji the way a reader sees them, leaving out the link pointer', () => {
    expect(emojiCount('비 오는 날 ☔ 러닝 🏃‍♀️\n링크는 댓글에 👇')).toBe(2)
  })

  // 2026-12-18: 광고 티 나는 쿠팡글은 조회가 0~9 로 묻혔다 — 광고 말·긴 글·이모지 범벅·😮‍💨·"A파세요, B파세요?" 는 고쳐 쓰게 한다
  it('flags ad words, long posts, emoji piles and the worn-out closers', () => {
    expect(coupangTextProblems('맥주 한 캔 따는 게 낙이에요 🍺\n로켓배송이라 바로 오더라고요\n다들 뭐 드세요?')[0]).toContain('"로켓배송"')
    for (const ad of ['장바구니에 담아 뒀어요', '육포 검색 1위예요', '출산 유아동 베스트 3위라 좋아요', '오늘 특가로 떴어요', '후기가 제일 많더라고요']) {
      expect(coupangTextProblems(`맥주 한 캔 따는 게 낙이에요\n${ad}\n다들 뭐 드세요?`).join(' '), ad).toContain('광고로 읽히는 말')
    }
    expect(coupangTextProblems('맥주 한 캔 🍺 따는 게 🔥 낙이에요 🥹\n다들 뭐 드세요? 🛒').join(' ')).toContain('이모지가 4개')
    expect(coupangTextProblems('새벽 수유가 길어요 😮‍💨\n다들 뭐 드세요?').join(' ')).toContain('😮‍💨')
    expect(coupangTextProblems('곱창이 생각나요\n다들 배달파예요, 집에서 굽는 파예요?').join(' ')).toContain('되풀이된 표현')
    const long = `${'아기 재우고 맥주 한 캔 따는 게 낙이에요\n'.repeat(9)}다들 뭐 드세요?`
    expect(coupangTextProblems(long).join(' ')).toContain('길다')
    // 리스트형은 번호 줄이 더 붙어 조금 더 길어도 된다
    expect(coupangTextProblems(long, { list: true }).join(' ')).not.toContain('길다')
  })

  it('asks once more when the post came back reading like an ad', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, opts: { toolName?: string }) =>
      opts.toolName === 'coupang_emoji'
        ? { text: POST_TEXT }
        : written(0, { text: '아기 재우고 맥주 한 캔 따는 게 낙인 분 저만 아니죠 😮‍💨\n소곱창 구이 장바구니에 담아 뒀어요 🛒 로켓배송이라 좋아요 🔥\n다들 야식 뭐 드세요? 링크는 댓글에 👇' }))
    const pick = await pickCoupangProduct(fakeClient([product(1)]), { keyword: '곱창', angle: 'snack' })
    expect(pick.text).toBe(POST_TEXT)
    expect(mocks.structured.mock.calls.map((c) => c[3].toolName)).toEqual(['coupang_post', 'coupang_emoji'])
  })

  it('mentions the link in the body only on some posts', async () => {
    const promptWith = async (r: number) => {
      mocks.structured.mockClear()
      aiAnswers(0)
      await pickCoupangProduct(fakeClient([product(1)]), { keyword: '곱창', angle: 'snack', random: () => r })
      return mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    }
    expect(await promptWith(0)).toContain('링크가 댓글에 있다는 말을 짧게 붙인다')
    expect(await promptWith(0.9)).toContain('링크 이야기를 본문에 쓰지 않는다')
  })

  it('also looks at the goldbox and best lists, labels where each came from, and keeps search results in the mix', async () => {
    aiAnswers(0)
    const lists: string[] = []
    const client = {
      ...fakeClient([product(1, { ratingCount: 5_000 })]),
      async discover(list: string) {
        lists.push(list)
        return list === 'goldbox'
          ? [product(11, { ratingCount: undefined, discountRate: 56 }), product(12, { valid: false })]
          : [product(21, { ratingCount: 40 }), product(22, { ratingCount: 10 })]
      },
    }
    await pickCoupangProduct(client, { angle: 'baby' })
    // 육아 방향은 출산·유아동 베스트와 골드박스 (2026-12-13 대개편)
    expect(lists).toEqual(['baby', 'goldbox'])
    const prompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    // 리뷰 수가 없는 골드박스 상품은 통과, 판매 중이 아닌 것·리뷰 10개뿐인 베스트는 뺀다
    expect(prompt).toContain('[골드박스 특가 1위] 상품 11')
    expect(prompt).toContain('[출산·유아동 베스트 1위] 상품 21')
    expect(prompt).toContain('24시간 안에 산 물건 전부에서 나온다')
    expect(prompt).not.toContain('상품 12')
    expect(prompt).not.toContain('상품 22')
    expect(prompt).toContain('[검색: 냉동 곱창] 상품 1')
  })

  it("does not search for today's deals — the goldbox list itself is the pool (2026-12-13)", async () => {
    aiAnswers(0)
    const lists: string[] = []
    const client = { ...fakeClient([product(1)]), async discover(list: string) { lists.push(list); return [product(41, { ratingCount: undefined, discountRate: 40 })] } }
    const pick = await pickCoupangProduct(client, { angle: 'deal' })
    expect(lists).toEqual(['goldbox'])
    expect(client.searched).toEqual([])
    expect(mocks.structured.mock.calls.map((c) => c[3].toolName)).toEqual(['coupang_post'])
    expect(pick).toMatchObject({ angle: 'deal', product: { productId: 41 } })
  })

  it('searches at most three keywords per post so ten posts a day stay under the search limit', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1)])
    await pickCoupangProduct(client, { angle: 'food' })
    expect(client.searched).toEqual(['냉동 곱창', '마른안주', '감바스 밀키트'])
  })

  it('still picks from the best lists when it cannot plan search keywords (#543)', async () => {
    aiAnswers(0)
    const answer = mocks.structured.getMockImplementation()!
    mocks.structured.mockImplementation(async (...args: Parameters<typeof answer>) => {
      if ((args[3] as { toolName?: string }).toolName === 'coupang_keywords') throw new Error('응답이 스키마와 다릅니다')
      return answer(...args)
    })
    const client = { ...fakeClient([product(1)]), async discover() { return [product(31, { ratingCount: 3_000 })] } }
    const pick = await pickCoupangProduct(client, { angle: 'food' })
    expect(client.searched).toEqual([])
    expect(pick.product.productId).toBe(31)
  })

  it('searches only the given keyword when a person types one', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1)])
    await pickCoupangProduct(client, { keyword: '수유쿠션', angle: 'baby' })
    expect(client.searched).toEqual(['수유쿠션'])
    expect(mocks.structured.mock.calls.map((c) => c[3].toolName)).toEqual(['coupang_post'])
  })

  it('asks for a hook image idea in the same call and carries it on the pick (2026-12-13)', async () => {
    aiAnswers(0)
    const pick = await pickCoupangProduct(fakeClient([product(1)]), { keyword: '곱창', angle: 'snack' })
    expect(pick.image).toEqual({ concept: written().image_concept, caption: '아기 재우고 한 잔' })
    const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
    expect(write[0]).toContain('## 후킹 이미지')
    expect((write[1] as { required: string[] }).required).toContain('image_concept')
    // 글자 없이 장면만으로 충분하면 문구는 비운다
    mocks.structured.mockImplementation(async () => written(0, { image_caption: '  ' }))
    expect((await pickCoupangProduct(fakeClient([product(2)]), { keyword: '곱창', angle: 'snack' })).image.caption).toBeNull()
  })

  describe('candidate photos (2026-11-22, every direction from 12-13)', () => {
    const jpeg = () => sharp({ create: { width: 600, height: 800, channels: 3, background: '#d8c8b8' } }).jpeg().toBuffer()
    const cdn = (id: number) => `https://thumbnail6.coupangcdn.com/thumbnails/remote/212x212ex/image/vendor_inventory/${id}.jpg`

    it('fetches the larger coupang thumbnail, falls back to the original, and skips other hosts', async () => {
      const body = await jpeg()
      const asked: string[] = []
      const fetcher = (async (url: string) => {
        asked.push(url)
        if (url.includes('/492x492ex/') && url.includes('/2.jpg')) return new Response('nope', { status: 404 })
        return new Response(new Uint8Array(body))
      }) as unknown as typeof fetch
      const cands = [1, 2, 3].map((id) => ({ keyword: 'k', product: product(id, { image: id === 3 ? 'https://evil.example/3.jpg' : cdn(id) }) }))
      const { images, index } = await candidatePhotos(cands, fetcher)
      expect(index).toEqual([0, 1])
      expect(images).toHaveLength(2)
      expect(images[0].mediaType).toBe('image/jpeg')
      const meta = await sharp(Buffer.from(images[0].base64, 'base64')).metadata()
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(492)
      expect(asked).toEqual([cdn(1).replace('212x212', '492x492'), cdn(2).replace('212x212', '492x492'), cdn(2)])
    })

    it('shows the AI each candidate photo — the hook image grows out of it', async () => {
      const body = await jpeg()
      vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(body))))
      try {
        aiAnswers(0)
        const lists: string[] = []
        const client = {
          ...fakeClient([product(1, { title: '냉동 곱창전골 밀키트', image: cdn(1) })]),
          async discover(list: string) { lists.push(list); return [product(21, { title: '한우 사골곰탕 500g', ratingCount: 900, image: cdn(21) })] },
        }
        const pick = await pickCoupangProduct(client, { angle: 'food' })
        expect(pick.angle).toBe('food')
        expect(lists).toEqual(['food', 'goldbox'])
        const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
        expect(write[0]).toContain('순서대로 #0, #1 의 사진이다')
        expect(write[0]).toContain('"먹어봤는데"')
        expect(write[3].images).toHaveLength(2)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('says so and sends no images when no candidate photo could be fetched', async () => {
      aiAnswers(0)
      await pickCoupangProduct(fakeClient([product(1)]), { keyword: '곱창', angle: 'snack' })
      const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
      expect(write[3].images).toBeUndefined()
      expect(write[0]).toContain('후보 사진을 받지 못했다')
    })
  })

  it('fails clearly when nothing passes the filters', async () => {
    aiAnswers(0)
    await expect(pickCoupangProduct(fakeClient([product(1, { ratingCount: 3 })]), { keyword: '곱창' })).rejects.toThrow('조건에 맞는 상품')
  })
})

describe('coupang posts', () => {
  const slotAt = (minutes: number) => {
    const r = createDraft({ type: 'post', text: '', media_type: 'TEXT', scheduled_at: new Date(Date.now() + minutes * 60_000).toISOString() }, { forceStatus: 'draft', allowEmpty: true })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(r.id)
    return getPost(r.id)!
  }

  it('tags the link with the post number so clicks can be counted per post (2026-12-03)', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1)])
    posts.setCoupangClientFactory(async () => client)
    const slot = slotAt(20)
    expect(await posts.fillCoupangSlot(slot)).toEqual({ ok: true })
    expect(client.subIds).toEqual([`th${slot.id}`])
    expect(db.prepare('SELECT sub_id FROM coupang_posts WHERE post_id=?').get(slot.id)).toEqual({ sub_id: `th${slot.id}` })
  })

  it('shows the AI which recent coupang posts got clicked, most first (2026-12-03)', async () => {
    const make = (title: string, keyword: string, clicks: number) => {
      const r = createDraft({ type: 'post', text: title }, { forceStatus: 'pending' })
      if (!r.ok) throw new Error(r.error)
      db.prepare("INSERT INTO coupang_posts(post_id, keyword, angle, title, sub_id, created_at) VALUES (?, ?, 'food', ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))")
        .run(r.id, keyword, title, `th${r.id}`)
      db.prepare("INSERT INTO coupang_subid_report(day, sub_id, clicks, orders, gmv, commission, fetched_at) VALUES ('2026-01-14', ?, ?, 0, 0, 0, 'x')").run(`th${r.id}`, clicks)
    }
    make('곱창전골 밀키트 2인분', '곱창전골 밀키트', 12)
    make('대용량 견과 믹스', '대용량 견과', 1)
    aiAnswers(0)
    await pickCoupangProduct(fakeClient([product(1)]), { angle: 'food' })
    const prompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_keywords')![0] as string
    expect(prompt).toContain('## 최근 쿠팡글 링크가 눌린 수')
    expect(prompt.indexOf('클릭 12')).toBeLessThan(prompt.indexOf('클릭 1 ·'))
    expect(prompt).toContain('검색어 곱창전골 밀키트')
  })

  it('keeps picking from the other keywords and best lists when one search fails (rate limit)', async () => {
    aiAnswers(0)
    const client = { ...fakeClient([]), async search(keyword: string) { if (keyword === '냉동 곱창') throw new Error('429'); return [product(5)] } }
    const pick = await pickCoupangProduct(client, { angle: 'snack' })
    expect(pick.product.productId).toBe(5)
  })

  it('falls back to a normal post right away when there are no API keys', async () => {
    delete process.env.COUPANG_ACCESS_KEY
    const slot = slotAt(20)
    expect(await posts.fillCoupangSlot(slot)).toMatchObject({ ok: false, error: expect.stringContaining('API 키가 없습니다') })
    expect(getPost(slot.id)?.kind).toBeNull()
  })

  it('fills a coupang slot and follows the same approval mode as normal posts', async () => {
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(1)]))
    const slot = slotAt(20)
    expect(await posts.fillCoupangSlot(slot)).toEqual({ ok: true })
    // 2026-12-15: 주제 태그를 방향 목록에서 — 가짜 응답은 태그를 주지 않아 그 방향 목록의 첫 낱말
    const { COUPANG_TAGS } = await import('@/lib/topic-tags')
    const { angle } = db.prepare('SELECT angle FROM coupang_posts WHERE post_id=?').get(slot.id) as { angle: keyof typeof COUPANG_TAGS }
    expect(getPost(slot.id)?.topic_tag).toBe(COUPANG_TAGS[angle][0])
    expect(mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0]).toContain('## 주제 태그')
    // 2026-12-14: 날씨·시기는 보지 않는다 — 시간대만
    const keywordPrompt = mocks.structured.mock.calls[0][0] as string
    expect(keywordPrompt).toContain('## 지금 상황')
    expect(keywordPrompt).not.toMatch(/날씨:|시기:/)
    expect(getPost(slot.id)).toMatchObject({ status: 'pending', kind: 'coupang', generation_token: null, scheduled_at: slot.scheduled_at })

    // 일반글과 같은 규칙 — 자동 게시 모드면 승인 없이 예약 시각에 올라간다
    setSettings({ auto_publish: true })
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(2)]))
    const auto = slotAt(40)
    expect(await posts.fillCoupangSlot(auto)).toEqual({ ok: true })
    expect(getPost(auto.id)).toMatchObject({ status: 'approved', kind: 'coupang' })
    setSettings({ auto_publish: false })
    expect(getPost(slot.id)!.text).toContain('소곱창 하나 찾아 놨어요')
    expect(db.prepare('SELECT product_id, url FROM coupang_posts WHERE post_id=?').get(slot.id)).toEqual({ product_id: 1, url: 'https://link.coupang.com/a/x1' })
    // 훅별 반응을 비교하려고 어떤 훅으로 썼는지 남긴다
    expect(COUPANG_HOOK_KEYS).toContain((db.prepare('SELECT hook FROM coupang_posts WHERE post_id=?').get(slot.id) as { hook: string }).hook)
  })

  it('rewrites an approved post that missed its day instead of asking for approval again (auto mode)', async () => {
    const { refreshStaleAutoPosts } = await import('@/lib/services/stale-refresh')
    setSettings({ auto_publish: true, active_hours_start: 8, active_hours_end: 23, posts_per_day_max: 5, min_gap_minutes: 60 })
    // 11/10 23:37 KST 에 승인했지만 게시 가능 시간이 끝나 못 올라간 쿠팡글 (#494 와 같은 경우)
    vi.setSystemTime(new Date('2026-11-10T14:37:00Z'))
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(1)]))
    const late = slotAt(20)
    expect(await posts.fillCoupangSlot(late)).toEqual({ ok: true })
    // 사람이 고친 글은 예전처럼 사람에게 묻는다
    const edited = createDraft({ type: 'post', text: '내가 직접 고친 글', media_type: 'TEXT' }, { forceStatus: 'approved' })
    if (!edited.ok) throw new Error(edited.error)

    // 다음 날 07:30 — 다시 써도 아직 못 올린다. 승인 상태로 기다린다
    vi.setSystemTime(new Date('2026-11-10T22:30:00Z'))
    expect(await refreshStaleAutoPosts()).toBeNull()
    expect(getPost(late.id)).toMatchObject({ status: 'approved', text: expect.stringContaining('소곱창 하나 찾아 놨어요') })

    // 08:10 — 지금 시각에 맞는 상품으로 다시 골라 승인까지 한다. 오늘 쿠팡 자리 하나를 대신해 하루 글 수를 지킨다
    vi.setSystemTime(new Date('2026-11-10T23:10:00Z'))
    const todaySlot = slotAt(240)
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(2)]))
    expect(await refreshStaleAutoPosts()).toBe(late.id)
    expect(getPost(todaySlot.id)).toMatchObject({ status: 'rejected', error: expect.stringContaining(`#${late.id}`) })
    expect(getPost(late.id)).toMatchObject({ status: 'approved', error: null, content_checked_at: '2026-11-10T23:10:00Z' })
    expect(db.prepare('SELECT product_id FROM coupang_posts WHERE post_id=?').get(late.id)).toEqual({ product_id: 2 })
    expect(await refreshStaleAutoPosts()).toBeNull()
    expect(getPost(edited.id)).toMatchObject({ status: 'approved', text: '내가 직접 고친 글' })
    setSettings({ auto_publish: false })
  })

  it('keeps the coupang slot and tries again while there is time, and only falls back at the last chance (#543)', async () => {
    posts.setCoupangClientFactory(async () => { throw new Error('쿠팡 응답 없음') })
    const slot = slotAt(25)
    expect(await posts.fillCoupangSlot(slot, { lastChance: false })).toEqual({ ok: false, error: '쿠팡 응답 없음', retry: true })
    expect(getPost(slot.id)).toMatchObject({ kind: 'coupang', text: '', status: 'draft', generation_token: null })
    expect(await posts.fillCoupangSlot(getPost(slot.id)!, { lastChance: true })).toEqual({ ok: false, error: '쿠팡 응답 없음' })
    expect(getPost(slot.id)).toMatchObject({ kind: null, text: '', status: 'draft' })
  })

  it('turns the slot into a normal post when coupang cannot be reached', async () => {
    const noLogin = slotAt(20)
    expect(await posts.fillCoupangSlot(noLogin)).toMatchObject({ ok: false })
    expect(getPost(noLogin.id)).toMatchObject({ kind: null, text: '', status: 'draft' })

    posts.setCoupangClientFactory(async () => { throw new Error('쿠팡 봇 차단') })
    const blocked = slotAt(30)
    expect(await posts.fillCoupangSlot(blocked)).toEqual({ ok: false, error: '쿠팡 봇 차단' })
    expect(getPost(blocked.id)).toMatchObject({ kind: null, text: '', status: 'draft', generation_token: null })
  })

  it('posts the disclosure and link as a self-thread once the post is up, only once', async () => {
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(1)]))
    const made = await posts.createCoupangPost()
    if (!made.ok) throw new Error(made.error)
    expect(getPost(made.id)).toMatchObject({ status: 'pending', kind: 'coupang', scheduled_at: null })
    expect(await posts.ensureCoupangLinks()).toBe(0)

    db.prepare("UPDATE posts SET status='published', threads_media_id='root-1', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(made.id)
    expect(await posts.ensureCoupangLinks()).toBe(1)
    expect(await posts.ensureCoupangLinks()).toBe(0)
    const link = db.prepare("SELECT * FROM posts WHERE type='self_thread'").get() as Record<string, unknown>
    expect(link).toMatchObject({
      status: 'approved', parent_post_id: made.id, reply_to_threads_id: 'root-1',
      link_attachment: 'https://link.coupang.com/a/x1',
      // 2026-12-14: 상품명·가격대·아쉬운 점 한 줄을 링크 위에
      text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.\n\n소곱창 모둠구이 · 1만 원대\n아쉬운 점: 2인분이라 넉넉하진 않아요\n\nhttps://link.coupang.com/a/x1',
    })
    expect(mocks.requestPublish).toHaveBeenCalledWith(link.id, link.content_revision)
    expect(posts.listCoupangPosts()[0]).toMatchObject({ id: made.id, link: { id: link.id, status: 'approved' } })
  })

  it("adds a tagged 'today's deals' (goldbox) link under the product link (2026-12-03)", async () => {
    aiAnswers(0)
    const pages: { url: string; subId?: string }[] = []
    const client = { ...fakeClient([product(1)]), async issuePage(url: string, opts?: { subId?: string }) { pages.push({ url, subId: opts?.subId }); return 'https://link.coupang.com/a/gold1' } }
    posts.setCoupangClientFactory(async () => client)
    const slot = slotAt(20)
    expect(await posts.fillCoupangSlot(slot)).toEqual({ ok: true })
    // 같은 글 꼬리표로 — 골드박스에서 난 클릭도 이 글의 실적이다
    expect(pages).toEqual([{ url: 'https://www.coupang.com/np/goldbox', subId: `th${slot.id}` }])
    db.prepare("UPDATE posts SET status='published', threads_media_id='root-2', published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(slot.id)
    await posts.ensureCoupangLinks()
    const link = db.prepare("SELECT * FROM posts WHERE type='self_thread' AND parent_post_id=?").get(slot.id) as Record<string, unknown>
    expect(link).toMatchObject({ link_attachment: 'https://link.coupang.com/a/x1',
      text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.\n\n소곱창 모둠구이 · 1만 원대\n아쉬운 점: 2인분이라 넉넉하진 않아요\n\nhttps://link.coupang.com/a/x1\n\n오늘 쿠팡 특가 모음도 같이 둘게요 👉 https://link.coupang.com/a/gold1' })
  })

  it('still writes the coupang post with the product link only when the goldbox link fails', async () => {
    aiAnswers(0)
    const client = { ...fakeClient([product(1)]), async issuePage() { throw new Error('429') } }
    posts.setCoupangClientFactory(async () => client)
    const slot = slotAt(20)
    expect(await posts.fillCoupangSlot(slot)).toEqual({ ok: true })
    expect(db.prepare('SELECT extra_url FROM coupang_posts WHERE post_id=?').get(slot.id)).toEqual({ extra_url: null })
  })

  it('runs an interrupted manual coupang task again when the server starts', async () => {
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(1)]))
    const { saveResume, loadResume } = await import('@/lib/services/resume-state')
    // 꺼지기 전에 '쿠팡글 만들기' 가 돌고 있었다
    saveResume('coupang-task', { type: 'create', keyword: '우산' })
    expect(posts.resumeCoupangTask()).toBe(true)
    await vi.waitFor(() => expect(posts.coupangWork().running).toBeNull())
    expect(posts.listCoupangPosts()).toHaveLength(1)
    expect(loadResume('coupang-task')).toBeNull()
  })

  it('does not let the normal regenerate rewrite a coupang post', async () => {
    const { regeneratePost } = await import('../src/lib/services/content-generator')
    const r = createDraft({ type: 'post', text: '쿠팡글 본문', generated_by: 'ai' }, { forceStatus: 'pending' })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(r.id)
    expect(await regeneratePost(r.id)).toMatchObject({ ok: false, error: expect.stringContaining('다른 상품으로') })
  })
})

describe('coupang performance report', () => {
  it('sums the API commission rows by day, keeps the tagged links apart, and groups orders by product (2026-12-03)', () => {
    const { daily, bySubId } = report.splitCommission([
      { date: '20261106', subId: '', click: 2, order: 1, gmv: 19900, commission: 597 },
      { date: '20261106', subId: 'th12', click: 3, order: 0, gmv: 0, commission: 0 },
      { date: 'total', click: 99 },
    ])
    expect(daily).toEqual([{ day: '2026-11-06', clicks: 5, orders: 1, gmv: 19900, commission: 597 }])
    expect(bySubId).toEqual([{ day: '2026-11-06', subId: 'th12', clicks: 3, orders: 0, gmv: 0, commission: 0 }])
    expect(report.productsFromOrders([
      { date: '20261106', productId: 7, productName: '우산', gmv: 19900, commission: 597 },
      { date: '20261107', productId: 7, productName: '우산', gmv: 19900, commission: 597 },
      { date: '20261107', productName: '번호 없음' },
    ])).toEqual([{ productId: 7, title: '우산', clicks: null, orders: 2, gmv: 39800, commission: 1194 }])
  })

  it('shows clicks per post through the link tag (2026-12-03)', () => {
    db.prepare("INSERT INTO coupang_daily_report(day,clicks,orders,gmv,commission,fetched_at) VALUES ('2026-11-06',9,1,19900,597,'x')").run()
    const post = createDraft({ type: 'post', text: '니트 원피스 글' }, { forceStatus: 'pending' })
    if (!post.ok) throw new Error(post.error)
    db.prepare("UPDATE posts SET kind='coupang' WHERE id=?").run(post.id)
    db.prepare("INSERT INTO coupang_posts(post_id, product_id, title, sub_id) VALUES (?, 7, '원피스', ?)").run(post.id, `th${post.id}`)
    db.prepare("INSERT INTO coupang_subid_report(day,sub_id,clicks,orders,gmv,commission,fetched_at) VALUES ('2026-11-06',?,4,1,19900,597,'x'),('2026-11-06','blog',3,0,0,0,'x')").run(`th${post.id}`)
    const p = report.coupangPerformance()
    expect(p.byPost[post.id]).toEqual({ clicks: 4, orders: 1, commission: 597 })
    expect(p.ours).toEqual({ clicks: 4, orders: 1, commission: 597 })
    // 프로필 링크는 따로 센다
    db.prepare("INSERT INTO coupang_subid_report(day,sub_id,clicks,orders,gmv,commission,fetched_at) VALUES ('2026-11-06','thprofile',2,0,0,0,'x')").run()
    expect(report.coupangPerformance()).toMatchObject({ ours: { clicks: 4 }, profile: { clicks: 2, orders: 0, commission: 0 } })
    expect(p.totals.clicks).toBe(9)
  })

  it('lines up clicks with the days our coupang posts went up and matches ordered products to posts', () => {
    db.prepare("INSERT INTO coupang_daily_report(day,clicks,orders,gmv,commission,fetched_at) VALUES ('2026-11-06',2,0,0,0,'2026-11-09T00:00:00Z'),('2026-11-07',5,1,19900,597,'2026-11-09T00:00:00Z')").run()
    const post = createDraft({ type: 'post', text: '우산 글' }, { forceStatus: 'pending' })
    if (!post.ok) throw new Error(post.error)
    db.prepare("UPDATE posts SET kind='coupang', status='published', published_at='2026-11-07T03:00:00Z' WHERE id=?").run(post.id)
    db.prepare("INSERT INTO coupang_posts(post_id, product_id, title) VALUES (?, 7, '우산')").run(post.id)
    db.prepare("INSERT INTO coupang_product_report(product_id,title,orders,gmv,commission,fetched_at) VALUES (7,'우산',1,19900,597,'x'),(8,'블로그 상품',1,1000,30,'x')").run()
    const p = report.coupangPerformance()
    expect(p.days.map((d) => [d.day, d.clicks, d.posts])).toEqual([['2026-11-06', 2, 0], ['2026-11-07', 5, 1]])
    expect(p.totals).toEqual({ clicks: 7, orders: 1, gmv: 19900, commission: 597 })
    expect(p.products.map((r) => [r.productId, r.postId])).toEqual([[7, post.id], [8, null]])
  })
})

// 2026-12-14 사용자: 반응이 잘 나오는 포맷 — 리스트형(상품 셋), 첫 답글에 제품명·가격대·단점 1줄
describe('list posts and the richer link reply', () => {
  it('makes one coupang post in ten a list, and only once nine single posts are behind it', () => {
    expect(pickFormat([])).toBe('single')
    expect(pickFormat(Array(8).fill(null))).toBe('single')
    expect(pickFormat(Array(9).fill(null))).toBe('list')
    expect(pickFormat(['list', ...Array(8).fill(null)])).toBe('single')
    expect(pickFormat([...Array(8).fill(null), 'list', null])).toBe('single')
    expect(pickFormat([...Array(9).fill(null), 'list'])).toBe('list')
  })

  it('writes the price as a rough band, since prices change', () => {
    expect(priceBand(19_900)).toBe('1만 원대')
    expect(priceBand(39_800)).toBe('3만 원대')
    expect(priceBand(7_500)).toBe('1만 원 이하')
    expect(priceBand(null)).toBeNull()
  })

  it('picks three products, links all three and asks for a numbered list post that never claims use', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, opts: { toolName?: string }) =>
      opts.toolName === 'coupang_keywords'
        ? { keywords: [{ keyword: '냉동 곱창', why: '야식' }]}
        : written(0, { picks: [2, 0, 1], names: ['곱창 셋', '곱창 하나', '곱창 둘'], downsides: ['양이 적어요', '', '데우는 데 10분'],
          text: '아기 재우고 맥주 한 캔, 데우기만 하면 되는 안주 3개 🍺\n리뷰 뒤져서 골랐어요 🔥\n1. 곱창 셋\n2. 곱창 하나\n3. 곱창 둘\n다들 야식 뭐 드세요? 링크는 댓글에 👇' }))
    const client = fakeClient([product(1), product(2), product(3), product(4)])
    const pick = await pickCoupangProduct(client, { angle: 'snack', format: 'list', subId: 'th9' })
    const prompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    expect(prompt).toContain('리스트형')
    expect(prompt).toContain('"정착템"')
    expect(client.issued).toEqual([3, 1, 2])
    expect(pick.product.productId).toBe(3)
    expect(pick.items?.map((i) => [i.product.productId, i.name, i.downside])).toEqual([[3, '곱창 셋', '양이 적어요'], [1, '곱창 하나', null], [2, '곱창 둘', '데우는 데 10분']])
    expect(posts.linkBody(pick)).toBe([
      '1. 곱창 셋 · 1만 원대 — 양이 적어요', 'https://link.coupang.com/a/x3', '',
      '2. 곱창 하나 · 1만 원대', 'https://link.coupang.com/a/x1', '',
      '3. 곱창 둘 · 1만 원대 — 데우는 데 10분', 'https://link.coupang.com/a/x2',
    ].join('\n'))
  })

  it('falls back to a single product when fewer than four candidates are left, and refuses a list answer with too few picks', async () => {
    aiAnswers(0)
    const one = await pickCoupangProduct(fakeClient([product(1), product(2)]), { angle: 'snack', format: 'list' })
    expect(one.items).toBeUndefined()
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, opts: { toolName?: string }) =>
      opts.toolName === 'coupang_keywords' ? { keywords: [{ keyword: '곱창', why: '야식' }] } : written(0))
    await expect(pickCoupangProduct(fakeClient([product(1), product(2), product(3), product(4)]), { angle: 'snack', format: 'list' }))
      .rejects.toThrow('3개')
  })

  it('keeps the link reply under the Threads limit by dropping the downsides first', () => {
    const long = '아'.repeat(70)
    const items = [1, 2, 3].map((id) => ({ keyword: 'k', product: product(id), url: `https://link.coupang.com/a/${'x'.repeat(30)}${id}`, name: '아주 긴 상품 이름 '.repeat(2), downside: long }))
    const body = posts.linkBody({ url: items[0].url, product: items[0].product, note: { name: items[0].name, downside: long }, items })
    expect(body).not.toContain(long)
    expect(posts.linkPostText(items[0].url, 'https://link.coupang.com/a/gold1', body).length).toBeLessThanOrEqual(500)
  })
})

describe('topic tags (2026-12-15)', () => {
  it('only uses a tag from the list for that kind of post', async () => {
    const { chooseTopicTag, COUPANG_TAGS, DAILY_TAGS } = await import('@/lib/topic-tags')
    expect(chooseTopicTag('#야식', COUPANG_TAGS.snack)).toBe('야식')
    expect(chooseTopicTag(' 홈 술 ', COUPANG_TAGS.snack)).toBe('홈술')
    expect(chooseTopicTag('사회성배터리', DAILY_TAGS)).toBe('육아')
    expect(chooseTopicTag(undefined, COUPANG_TAGS.baby)).toBe('육아템')
    // Threads 가 받지 않는 글자(마침표·앰퍼샌드)가 목록에 없다
    for (const tag of [...DAILY_TAGS, ...Object.values(COUPANG_TAGS).flat()]) expect(tag).not.toMatch(/[.&#\s]/)
  })
})
