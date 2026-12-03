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
vi.mock('@/lib/coupang/weather', () => ({ seoulWeather: async () => '서울 · 오늘 비, 3~9도, 비 올 확률 80%' }))

const { coupangShare, planToday } = await import('@/lib/scheduler/planner')
const { peakLabel, pickCoupangMinutes } = await import('@/lib/coupang/timing')
const { seasonalNotes } = await import('@/lib/coupang/season')
const { setSettings } = await import('@/lib/settings')
const { COUPANG_HOOKS, COUPANG_HOOK_KEYS, COUPANG_TURNS, wantsPadding, candidatePhotos, coupangTextProblems, eligible, emojiCount, pickAngle, pickCoupangProduct, pickHook, popularity } = await import('@/lib/coupang/picker')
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
  productId: id, itemId: id * 10, vendorItemId: id * 100, title: `상품 ${id} 자동 장우산, 1개, 블랙`,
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

/** AI 응답: 검색어 계획 → 고르기·글쓰기 */
function aiAnswers(pick = 0) {
  mocks.structured.mockImplementation(async (_prompt: string, _schema: unknown, _zod: unknown, opts: { toolName?: string }) =>
    opts.toolName === 'coupang_keywords'
      ? { keywords: [{ keyword: '자동 장우산', why: '장마' }, { keyword: '휴대용 가습기', why: '건조' }, { keyword: '압축팩', why: '여행' }] }
      : { pick, reason: '리뷰가 많고 지금 필요한 물건', text: '우산 펴다 손 다 젖는 사람 나만 아니죠 ☔\n버튼 하나로 펴지는 자동 장우산 😮‍💨\n다들 우산 뭐 써요? 링크는 댓글에 👇' })
}

describe('daily plan', () => {
  const minuteOf = (iso: string) => {
    const d = new Date(new Date(iso).getTime() + 9 * 3_600_000)
    return d.getUTCHours() * 60 + d.getUTCMinutes()
  }
  const plan = () => (db.prepare("SELECT kind, scheduled_at FROM posts WHERE type='post' ORDER BY scheduled_at").all() as { kind: string | null; scheduled_at: string }[])
    .map((r) => ({ kind: r.kind, minute: minuteOf(r.scheduled_at) }))

  it('puts the coupang share in the hours people shop most and fills the rest with normal posts', async () => {
    // 2026-01-15 목요일 00:05 KST — 하루 6개 중 1일에 2개
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 6, posts_per_day_max: 6, active_hours_start: 8, active_hours_end: 23, min_gap_minutes: 60, coupang_every_days: 1, coupang_count: 2, shari_every_days: 0, cabin_every_days: 0, last_planned_date: '' })
    await planToday()
    const rows = plan()
    expect(rows).toHaveLength(6)
    const coupang = rows.filter((r) => r.kind === 'coupang')
    expect(coupang).toHaveLength(2)
    expect(coupang.every((r) => peakLabel(r.minute, false) !== null)).toBe(true)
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

  it('can place two coupang posts back to back when the big windows are all that is left', () => {
    const minutes = pickCoupangMinutes({
      count: 3, weekend: false, earliest: 19 * 60, latest: 23 * 60 - 1, random: () => 0,
      fits: (m, chosen) => chosen.every((c) => Math.abs(c - m) >= 30),
    })
    expect(minutes).toEqual([19 * 60, 21 * 60, 21 * 60 + 30])
  })

  it('leans coupang posts toward daytime — a one-coupang weekday mostly lands at lunch or in the afternoon', () => {
    const pick = (random?: () => number) => pickCoupangMinutes({ count: 1, weekend: false, earliest: 8 * 60, latest: 23 * 60 - 1, random, fits: () => true })[0]
    // 같은 수가 나오면 맨 앞(점심) 창
    expect(pick(() => 0)).toBe(11 * 60 + 30)
    let day = 0
    for (let i = 0; i < 2000; i++) if (pick() < 17 * 60) day++
    expect(day / 2000).toBeGreaterThan(0.65)
    expect(day / 2000).toBeLessThan(0.9)
  })

  it('does nothing for coupang when switched off', async () => {
    vi.setSystemTime(new Date('2026-01-14T15:05:00Z'))
    setSettings({ posts_per_day_min: 3, posts_per_day_max: 3, active_hours_start: 8, active_hours_end: 23, min_gap_minutes: 60, coupang_every_days: 0, shari_every_days: 0, cabin_every_days: 0, last_planned_date: '' })
    await planToday()
    expect(plan().map((r) => r.kind)).toEqual([null, null, null])
  })

  it('knows the season people are shopping for', () => {
    expect(seasonalNotes('2026-11-20').join(' ')).toContain('김장철')
    expect(seasonalNotes('2026-07-01').join(' ')).toContain('장마')
    expect(seasonalNotes('2027-01-20').join(' ')).toContain('설 연휴')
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
  })

  it('ranks by how much it sold', () => {
    expect(popularity(product(1, { ratingCount: 30_000 }))).toBeGreaterThan(popularity(product(2, { ratingCount: 300 })))
  })

  it('shows the AI the best sellers first and links the one it chose', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1, { ratingCount: 150 }), product(2, { ratingCount: 40_000 }), product(3, { isSoldOut: true })])
    const pick = await pickCoupangProduct(client, { angle: 'daily' })
    expect(pick.product.productId).toBe(2)
    expect(pick.url).toBe('https://link.coupang.com/a/x2')
    expect(client.issued).toEqual([2])
    const writePrompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    expect(writePrompt).not.toContain('상품 3')
    expect(writePrompt).toContain('써봤는데')
    expect(writePrompt).toContain('## 지금 상황')
    // 인물의 '제품명 먼저 언급 금지' 는 이 글에만 풀어 준다
    expect(mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![3].system).toContain('적용하지 않는다')
  })

  it('rotates the opening hook, keeps the ex-crew tip for crew posts, and avoids the last two hooks', () => {
    expect(pickHook('daily', [], () => 0.99)).not.toBe('crew_tip')
    for (let i = 0; i < 20; i++) expect(pickHook('daily', [], () => i / 20)).not.toBe('crew_tip')
    expect(COUPANG_HOOK_KEYS.map((_, i) => pickHook('crew', [], () => i / COUPANG_HOOK_KEYS.length))).toContain('crew_tip')
    for (let i = 0; i < 20; i++) expect(['relate', 'fact']).not.toContain(pickHook('daily', ['relate', 'fact', 'versus'], () => i / 20))
  })

  it('flags plain, stock-phrase and question-less posts for one rewrite', () => {
    expect(coupangTextProblems('우산 펴다 손 젖는 사람 나만 아니죠 ☔\n자동 장우산 😮‍💨\n다들 뭐 써요? 링크는 댓글에 👇')).toEqual([])
    const problems = coupangTextProblems('비 와서 우산 있으면 좋겠다 싶어서 찾아봄 ☔\n자동 장우산 😮‍💨\n링크는 댓글에 둘게요 👇')
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('있으면 좋겠다')
    expect(problems[1]).toContain('질문')
  })

  it('tells the writer which hook to open with, bans stock phrases, and shows recent openers to avoid', async () => {
    const old = createDraft({ type: 'post', text: '11월 들어서 아침에 목이 칼칼함\n둘째 줄', media_type: 'TEXT' }, { forceStatus: 'approved' })
    if (!old.ok) throw new Error(old.error)
    db.prepare("INSERT INTO coupang_posts(post_id, keyword, angle, hook, title) VALUES (?, '가습기', 'crew', 'relate', '미니 가습기')").run(old.id)
    aiAnswers(0)
    const pick = await pickCoupangProduct(fakeClient([product(1)]), { keyword: '우산', angle: 'daily' })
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

  it('asks once more for emoji when the post came back too plain', async () => {
    mocks.structured.mockImplementation(async (_p: string, _s: unknown, _z: unknown, opts: { toolName?: string }) =>
      opts.toolName === 'coupang_emoji'
        ? { text: '우산 펴다 손 다 젖는 사람 나만 아니죠 ☔\n버튼 하나로 펴지는 자동 장우산 😮‍💨\n다들 우산 뭐 써요? 링크는 댓글에 👇' }
        : { pick: 0, reason: '이유', text: '우산 펴다 손 다 젖는 사람 나만 아니죠\n버튼 하나로 펴지는 자동 장우산\n다들 우산 뭐 써요? 링크는 댓글에 👇' })
    const pick = await pickCoupangProduct(fakeClient([product(1)]), { keyword: '우산', angle: 'daily' })
    expect(emojiCount(pick.text)).toBe(2)
    expect(mocks.structured.mock.calls.map((c) => c[3].toolName)).toEqual(['coupang_post', 'coupang_emoji'])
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
    await pickCoupangProduct(client, { angle: 'daily' })
    // 일상 방향은 골드박스와 생활용품·뷰티·홈인테리어·스포츠 베스트 (2026-12-03 넓힘), 패션 베스트는 패션 방향에서만
    expect(lists).toEqual(['goldbox', 'living', 'beauty', 'home', 'sports'])
    const prompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')![0] as string
    // 리뷰 수가 없는 골드박스 상품은 통과, 판매 중이 아닌 것·리뷰 10개뿐인 베스트는 뺀다
    expect(prompt).toContain('[골드박스 특가 1위] 상품 11')
    expect(prompt).toContain('[생활용품 베스트 1위] 상품 21')
    expect(prompt).toContain('24시간 안에 산 물건 전부에서 나온다')
    expect(prompt).not.toContain('상품 12')
    expect(prompt).not.toContain('상품 22')
    expect(prompt).toContain('[검색: 자동 장우산] 상품 1')
  })

  it('still picks from the best lists when it cannot plan search keywords (#543)', async () => {
    aiAnswers(0)
    const answer = mocks.structured.getMockImplementation()!
    mocks.structured.mockImplementation(async (...args: Parameters<typeof answer>) => {
      if ((args[3] as { toolName?: string }).toolName === 'coupang_keywords') throw new Error('응답이 스키마와 다릅니다')
      return answer(...args)
    })
    const client = { ...fakeClient([product(1)]), async discover() { return [product(31, { ratingCount: 3_000 })] } }
    const pick = await pickCoupangProduct(client, { angle: 'daily' })
    expect(client.searched).toEqual([])
    expect(pick.product.productId).toBe(31)
  })

  it('searches only the given keyword when a person types one', async () => {
    aiAnswers(0)
    const client = fakeClient([product(1)])
    await pickCoupangProduct(client, { keyword: '목베개', angle: 'crew' })
    expect(client.searched).toEqual(['목베개'])
    expect(mocks.structured.mock.calls.map((c) => c[3].toolName)).toEqual(['coupang_post'])
  })

  describe('women fashion (2026-11-22)', () => {
    const jpeg = () => sharp({ create: { width: 600, height: 800, channels: 3, background: '#d8c8b8' } }).jpeg().toBuffer()
    const cdn = (id: number) => `https://thumbnail6.coupangcdn.com/thumbnails/remote/212x212ex/image/vendor_inventory/${id}.jpg`

    it('takes turns instead of chance: fashion 3 of 5, then crew 3 of 10 among the rest (2026-11-28, 3/5 from 12-02)', () => {
      expect(COUPANG_TURNS).toEqual({ fashion: { take: 3, of: 5 }, crew: { take: 3, of: 10 }, padding: { take: 3, of: 10 } })
      const angles: string[] = []
      for (let i = 0; i < 50; i++) angles.unshift(pickAngle({ angles }))
      const count = (a: string) => angles.filter((x) => x === a).length
      expect(count('fashion')).toBe(30)
      expect(count('crew')).toBe(6)
      // 패션 아닌 글이 두 번 연달아 나오지 않는다 (5개 중 3개)
      expect(angles.some((a, i) => a !== 'fashion' && angles[i + 1] !== undefined && angles[i + 1] !== 'fashion')).toBe(false)
      // 최근 4개 중 이미 3개가 패션이면 이번엔 아니고, 2개뿐이면 이번이 패션 차례
      expect(pickAngle({ angles: ['fashion', 'daily', 'fashion', 'fashion'] })).not.toBe('fashion')
      expect(pickAngle({ angles: ['daily', 'fashion', 'daily', 'fashion'] })).toBe('fashion')
    })

    it('accepts fashion items with fewer reviews but never underwear or swimwear', () => {
      const knit = product(1, { title: '여성 골지 슬림 니트 원피스', ratingCount: 40 })
      expect(eligible(knit, new Set())).toBe(false)
      expect(eligible(knit, new Set(), false, true)).toBe(true)
      for (const title of ['여성 레이스 란제리 세트', '여성 심리스 브라렛', '여성 원피스 수영복']) {
        expect(eligible(product(2, { title, ratingCount: 5_000 }), new Set(), false, true)).toBe(false)
      }
    })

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

    it('searches women clothing, looks only at the fashion best list, and shows the AI each candidate photo', async () => {
      const body = await jpeg()
      vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(body))))
      try {
        aiAnswers(0)
        const lists: string[] = []
        const client = {
          ...fakeClient([product(1, { title: '여성 골지 니트 원피스', ratingCount: 60, image: cdn(1) })]),
          async discover(list: string) { lists.push(list); return [product(21, { title: '여성 크롭 가디건', ratingCount: 900, image: cdn(21) })] },
        }
        const pick = await pickCoupangProduct(client, { angle: 'fashion' })
        expect(pick.angle).toBe('fashion')
        expect(lists).toEqual(['fashion'])
        const keywordPrompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_keywords')![0] as string
        expect(keywordPrompt).toContain('20~30대 여성 패션 의류')
        expect(keywordPrompt).toContain('몸에 붙어 라인이 드러나는 핏을 먼저')
        expect(keywordPrompt).toContain('"오버핏", "루즈핏" 은 검색어에 넣지 않는다')
        expect(keywordPrompt).not.toContain('실용 생활용품')
        const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
        expect(write[0]).toContain('## 패션 상품 고르는 법')
        expect(write[0]).toContain('오버핏·박스핏으로 몸 라인이 가려지는 옷은 뒤로 미룬다')
        expect(write[0]).toContain('순서대로 #0, #1 의 사진이다')
        expect(write[0]).toContain('"입어봤는데"')
        expect(write[3].images).toHaveLength(2)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('mixes in women padding for some winter fashion posts only (2026-11-22)', async () => {
      const at = (iso: string) => ({ postAt: new Date(iso), weather: null })
      const due = { angles: [], winterFashionPadding: [false, false, false, false] }
      const justDid = { angles: [], winterFashionPadding: [true, false, false, false] }
      expect(wantsPadding(at('2026-11-22T03:00:00Z'), due)).toBe(true)
      expect(wantsPadding(at('2026-11-22T03:00:00Z'), justDid)).toBe(false)
      expect(wantsPadding(at('2027-02-10T03:00:00Z'), due)).toBe(true)
      expect(wantsPadding(at('2027-03-01T03:00:00Z'), due)).toBe(false)
      expect(wantsPadding(at('2026-07-01T03:00:00Z'), due)).toBe(false)

      // 겨울 패션 쿠팡글 넷이 모두 패딩이 아니었으면 이번엔 패딩 차례
      for (let i = 0; i < 4; i++) {
        const draft = createDraft({ text: `겨울 니트 ${i}` }, { forceStatus: 'pending' })
        if (!draft.ok) throw new Error(draft.error)
        db.prepare("INSERT INTO coupang_posts(post_id, keyword, angle, title, created_at) VALUES (?, '여성 니트', 'fashion', '여성 골지 니트', ?)")
          .run(draft.id, `2026-12-0${i + 1}T03:00:00Z`)
      }
      {
        vi.setSystemTime(new Date('2026-12-05T03:00:00Z'))
        aiAnswers(0)
        await pickCoupangProduct(fakeClient([product(1, { title: '여성 슬림 숏패딩', ratingCount: 60 })]), { angle: 'fashion' })
        const keywordPrompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_keywords')![0] as string
        expect(keywordPrompt).toContain('검색어 하나를 여성 패딩으로 넣는다')
        mocks.structured.mockClear()
        aiAnswers(0)
        await pickCoupangProduct(fakeClient([product(2)]), { angle: 'daily' })
        expect(mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_keywords')![0]).not.toContain('여성 패딩')
      }
    })

    it('does not send photos for other directions', async () => {
      aiAnswers(0)
      await pickCoupangProduct(fakeClient([product(1, { image: cdn(1) })]), { keyword: '우산', angle: 'daily' })
      const write = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_post')!
      expect(write[3].images).toBeUndefined()
      expect(write[0]).not.toContain('패션 상품 고르는 법')
    })
  })

  it('fails clearly when nothing passes the filters', async () => {
    aiAnswers(0)
    await expect(pickCoupangProduct(fakeClient([product(1, { ratingCount: 3 })]), { keyword: '우산' })).rejects.toThrow('조건에 맞는 상품')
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
      db.prepare("INSERT INTO coupang_posts(post_id, keyword, angle, title, sub_id, created_at) VALUES (?, ?, 'fashion', ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))")
        .run(r.id, keyword, title, `th${r.id}`)
      db.prepare("INSERT INTO coupang_subid_report(day, sub_id, clicks, orders, gmv, commission, fetched_at) VALUES ('2026-01-14', ?, ?, 0, 0, 0, 'x')").run(`th${r.id}`, clicks)
    }
    make('여성 골지 니트 원피스', '여성 니트 원피스', 12)
    make('극세사 무릎담요', '무릎담요', 1)
    aiAnswers(0)
    await pickCoupangProduct(fakeClient([product(1)]), { angle: 'daily' })
    const prompt = mocks.structured.mock.calls.find((c) => c[3].toolName === 'coupang_keywords')![0] as string
    expect(prompt).toContain('## 최근 쿠팡글 링크가 눌린 수')
    expect(prompt.indexOf('클릭 12')).toBeLessThan(prompt.indexOf('클릭 1 ·'))
    expect(prompt).toContain('검색어 여성 니트 원피스')
  })

  it('keeps picking from the other keywords and best lists when one search fails (rate limit)', async () => {
    aiAnswers(0)
    const client = { ...fakeClient([]), async search(keyword: string) { if (keyword === '자동 장우산') throw new Error('429'); return [product(5)] } }
    const pick = await pickCoupangProduct(client, { angle: 'daily' })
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
    expect(mocks.structured.mock.calls[0][0]).toContain('오늘 비, 3~9도')
    expect(getPost(slot.id)).toMatchObject({ status: 'pending', kind: 'coupang', generation_token: null, scheduled_at: slot.scheduled_at })

    // 일반글과 같은 규칙 — 자동 게시 모드면 승인 없이 예약 시각에 올라간다
    setSettings({ auto_publish: true })
    aiAnswers(0)
    posts.setCoupangClientFactory(async () => fakeClient([product(2)]))
    const auto = slotAt(40)
    expect(await posts.fillCoupangSlot(auto)).toEqual({ ok: true })
    expect(getPost(auto.id)).toMatchObject({ status: 'approved', kind: 'coupang' })
    setSettings({ auto_publish: false })
    expect(getPost(slot.id)!.text).toContain('자동 장우산')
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
    expect(getPost(late.id)).toMatchObject({ status: 'approved', text: expect.stringContaining('자동 장우산') })

    // 08:10 — 지금 날씨에 맞는 상품으로 다시 골라 승인까지 한다. 오늘 쿠팡 자리 하나를 대신해 하루 글 수를 지킨다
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
      text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.\n\nhttps://link.coupang.com/a/x1',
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
      text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.\n\nhttps://link.coupang.com/a/x1\n\n오늘 쿠팡 특가 모음도 같이 둠 👉 https://link.coupang.com/a/gold1' })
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
