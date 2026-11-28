/**
 * '스하리 1000명 프로젝트' 시리즈 (2026-11-10 사용자: 1~2일에 한 번, 태그 달고, 1000명이 되면 2000명 프로젝트로).
 *
 * 목표 숫자는 최근 팔로워 수로 정한다 — 1000명 단위로 다음 고개 (529명 → 1000, 1000명 → 2000).
 * 주제 태그는 Threads 에서 가장 많이 쓰는 '스하리 1000명 프로젝트' 모양을 그대로 쓴다 (사용자 캡처 10장 중 대부분).
 *
 * 쓰는 법은 사용자가 캡처해 준 반응 좋은 글(댓글 50~500개)에서 뽑았다 (2026-11-10):
 * - 지금 몇 명인지 숫자로 알리기 ("드디어 400명이다", "어제 150명 돌파", "2.8만 명 됐어")
 * - 처음·초보라는 고백 ("오늘 처음 시작이라 너무 어려워", "스하리의 뜻을 어제 알게 된 초보")
 * - 이모지 글머리로 짧은 자기소개 목록 (직업·MBTI·특이사항·직업병·자주 하는 말)
 * - 시간대 인사 ("출근 완료", "점심시간 오기 전에 스하리 한 줄만", "야간반 스치니들")
 * - 같이 크자는 제안과 행동 유도 ("스하리 남겨주면 늦더라도 꼭 찾아갈게", "뒷삭 없이")
 * 스레드 은어: 스하리(인사·팔로우), 반하리(돌려주기), 스친·스치니(스레드 친구), 뒷삭(나중에 몰래 언팔), 스레드 훈풍.
 */
import { getDb } from '@/lib/db'

export const SERIES_KIND = 'shari'

/**
 * 스하리 글에 승무원 유니폼 사진을 붙이는 차례 — 스하리 글 2개 중 1개, 번갈아 (2026-11-27 사용자: "유니폼 사진은 스하리 모으는
 * 글에 올리면 많이 유입될 것 같아. 일반글(사진)과 스하리 글에 반반 섞으면" → 2026-11-28 확률 대신 차례로, turns.ts).
 * 유니폼이 아닌 사진은 스하리 글에 붙이지 않는다.
 */
export const SHARI_UNIFORM_TURN = { take: 1, of: 2 } as const

/**
 * 승무원 유니폼 사진 — 인물 카테고리의 '근무 중' 과 '유니폼 셀카' (media/categories.ts 의 PERSON_GROUPS work·uniform).
 * 여기 직접 적는 건 content-generator 가 media 모듈을 끌어오지 않게 하려는 것 — 두 목록이 같은지는 테스트가 본다.
 */
export const UNIFORM_CATEGORIES = ['crew_cabin', 'crew_lavatory', 'crew_airport', 'crew_group', 'uniform_mirror', 'uniform_portrait'] as const

export function isUniformPhoto(asset: { subject: string | null; category: string | null }): boolean {
  return asset.subject === 'person' && (UNIFORM_CATEGORIES as readonly string[]).includes(asset.category ?? '')
}

export type ShariSeries = { followers: number | null; target: number; tag: string; instruction: string }

/** 다음 1000명 고개 — 529 → 1000, 1000 → 2000, 2350 → 3000 */
export function nextMilestone(followers: number | null): number {
  if (followers === null || !Number.isFinite(followers) || followers < 0) return 1000
  return (Math.floor(followers / 1000) + 1) * 1000
}

export const shariTag = (target: number) => `스하리 ${target}명 프로젝트`

function latestFollowers(): number | null {
  const row = getDb().prepare('SELECT followers_count FROM metrics_snapshots WHERE followers_count IS NOT NULL ORDER BY id DESC LIMIT 1')
    .get() as { followers_count: number } | undefined
  return row?.followers_count ?? null
}

function recentShariTexts(limit = 4): string[] {
  return (getDb().prepare(`SELECT text FROM posts WHERE type='post' AND kind='shari' AND text<>'' AND status<>'rejected'
    ORDER BY id DESC LIMIT ?`).all(limit) as { text: string }[]).map((r) => r.text)
}

export function shariSeries(opts: { photo?: boolean } = {}): ShariSeries {
  const followers = latestFollowers()
  const target = nextMilestone(followers)
  // 6시간마다 모은 숫자라 지금과 조금 다를 수 있다 — 10명 단위로 내려서 말하게 한다 ("520명 넘었어")
  const rounded = followers === null ? null : Math.floor(followers / 10) * 10
  const recent = recentShariTexts()
  const instruction = [
    `## 이번 글: '${shariTag(target)}' 시리즈`,
    'Threads 의 스하리 문화(서로 팔로우·인사하며 같이 크는 놀이)에 참여하는 글이다. 이 계정이 팔로워를 빨리 늘리는 데 가장 중요한 글이다.',
    rounded !== null
      ? `지금 팔로워는 ${rounded}명대, 목표는 ${target}명이다 (${target - (followers ?? 0)}명 남음). 숫자는 "${rounded}명 넘었다" 처럼 대략으로만 쓴다.`
      : `목표는 ${target}명이다. 지금 팔로워 수는 모르니 숫자를 지어내지 않는다.`,
    '',
    '반응이 좋은 스하리 글의 공통점 (댓글 50~500개 달린 글들에서 뽑았다):',
    '- 지금 몇 명인지, 얼마나 남았는지 숫자로 알린다',
    '- 짧고 들뜬 말투, 줄바꿈 많이, 이모지 2~4개 (🔥 🙌 🥹 💛 🚀 ✈️ 같은 것)',
    '- 같이 크자는 제안과 행동 유도: "스하리 남겨주면 늦더라도 한 명씩 꼭 찾아갈게", "뒷삭 없이", "같이 1000명 가보자"',
    '- 가끔은 이모지 글머리로 짧은 자기소개 목록 (직업: 전직 승무원 4년 / MBTI / 특이사항 / 직업병 / 자주 하는 말) — 승무원만의 디테일이 있으면 눈에 띈다',
    '- 가끔은 시간대 인사로 시작 ("점심 먹기 전에 스하리 한 줄만", "퇴근한 스치니들 모여라", "야간반 손")',
    '- 스레드 은어를 자연스럽게: 스하리, 반하리, 스친·스치니, 뒷삭',
    '',
    '지킬 것:',
    '- "반하리 완료", "다 팔로우했어" 처럼 아직 하지 않은 일을 했다고 쓰지 않는다. 리포스트를 약속하지 않는다.',
    '- 팔로워 수를 부풀리지 않는다. 다른 계정을 깎아내리지 않는다.',
    '- 이 인물의 말투(담백, 홍보 말투 금지)는 이 글에서만 조금 더 들떠도 된다. 그래도 "여러분~!" 같은 방송 말투는 쓰지 않는다.',
    '- 주제 태그는 코드가 단다. 본문에 해시태그를 넣지 않는다.',
    ...(opts.photo ? [
      '',
      '## 사진',
      '- 승무원 시절 유니폼 사진 한 장이 같이 올라간다. 글의 중심은 여전히 스하리다 — 사진 설명을 길게 하지 않고, 한 줄 정도로만 엮는다 ' +
        '(예: "승무원 시절 사진 하나 투척", "이 사진 기억하는 스치니 있을까"). 사진에 보이지 않는 장소·날짜·사건은 지어내지 않는다.',
    ] : []),
    ...(recent.length ? ['', '## 최근에 올린 스하리 글 (같은 틀·첫 줄·끝맺음을 반복하지 않는다)', ...recent.map((t, i) => `${i + 1}. ${t.replace(/\n+/g, ' / ').slice(0, 160)}`)] : []),
  ].filter((l) => l !== undefined).join('\n')
  return { followers, target, tag: shariTag(target), instruction }
}

/** 오늘 스하리 글 자리를 만들어야 하는지 — N일에 한 번. 최근 N-1일 안(오늘 포함)에 스하리 글이 있으면 쉰다 */
export function shariDue(everyDays: number, dayStart: number): boolean {
  if (!Number.isInteger(everyDays) || everyDays < 1) return false
  const since = new Date(dayStart - (everyDays - 1) * 86_400_000).toISOString()
  return !getDb().prepare(`SELECT 1 FROM posts WHERE type='post' AND kind='shari' AND status<>'rejected'
    AND julianday(COALESCE(published_at, scheduled_at, created_at)) >= julianday(?) LIMIT 1`).get(since)
}
