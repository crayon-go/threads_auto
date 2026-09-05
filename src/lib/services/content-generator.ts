/**
 * 페르소나 기반 글 생성.
 *
 * 이 파일이 지키려는 것 세 가지
 * 1. **같은 말을 반복하지 않는다.** 하루 몇 개씩 몇 달을 올리는 계정이라
 *    최근 글 목록을 프롬프트에 넣어 소재·문장 구조 중복을 직접 막는다.
 *    (모델은 자기가 어제 뭘 썼는지 모른다 — 알려 줘야 한다.)
 * 2. **길이·태그 규칙을 코드가 최종 보증한다.** Bedrock 에서는 `strict` 스키마를
 *    못 쓰므로(clients/claude.ts 주석 참고) 모델이 500자를 넘기거나 topic_tag 에
 *    마침표를 넣을 수 있다. 재요청 → 그래도 안 되면 문장 경계에서 자른다.
 * 3. **사진이 있으면 사진을 보고 쓴다.** 비전으로 실제 이미지를 넣어야
 *    "관련 없는 글 + 사진" 조합이 안 나온다.
 */
import fs from 'node:fs/promises'
import sharp from 'sharp'
import { z } from 'zod'
import { logInfo, logWarn } from '@/lib/activity-log'
import {
  ClaudeNotConfiguredError,
  generateStructured,
  isClaudeConfigured,
  withRetry,
  type ImageInput,
} from '@/lib/clients/claude'
import { getDb } from '@/lib/db'
import {
  attachToPost,
  listUsableAssets,
  releaseAssets,
  reserveAssets,
  variationPath,
  type MediaAssetRow,
} from '@/lib/services/media-manager'
import { createDraft, deleteDraft } from '@/lib/services/composer'
import { getPost, getPostMedia } from '@/lib/services/queue'
import { getPersona, personaPrompt } from '@/lib/services/persona'
import { getSettings } from '@/lib/settings'
import { TEXT_LIMIT, validateTopicTag, type MediaType } from '@/lib/status'
import { SQL_NOW } from '@/lib/time'
import { isVoiceKey, pickVoice, VOICE_BANS, VOICES, type VoiceKey } from '@/lib/services/voice'

/* ── 글의 결(angle) ───────────────────────────────────────────
 * 매번 "일상글 써 줘" 라고만 하면 비슷한 글이 나온다. 결을 골라 지시에 넣으면
 * 같은 페르소나로도 표면이 달라진다. 성과 분석(Phase 7)에서 어느 결이 잘 먹혔는지
 * 보려고 posts.angle 에 저장한다.
 */
export const ANGLES = {
  question: {
    label: '질문',
    /** 참여 유도가 목적 — 사용자가 명시적으로 원한 유형이라 비중을 높게 잡는다 */
    prompt:
      '독자에게 묻는 글. 내 상황을 2~3문장으로 먼저 꺼내 놓고, 마지막에 답하기 쉬운 질문 하나로 닫는다. ' +
      '질문은 예/아니오로 끝나지 않게, 각자의 경험을 말하게 만드는 형태로 쓴다. ' +
      '"혹시 다들 이런 적 있어?", "다들 어떻게 해?" 처럼 친구에게 묻듯이 쓴다. ' +
      '선택지를 번호로 제시하면 답글이 잘 달린다 — 어울리는 소재라면 써도 좋다.',
  },
  daily: {
    label: '일상에서 있었던 일',
    // 이전 지시는 "장면과 감각에서 끝낸다" 였다. 그 결과 냉장고 문을 열고 두부를 굽는
    // 장면만 나열하다 끝나는 글이 나왔다 — 사용자가 "무슨 말을 하려는지 모르겠다" 고 한
    // 그 글이다. 교훈을 막으려던 지시가 **할 말 자체를 없앴다.** 사건을 요구하도록 바꾼다.
    prompt:
      '오늘 있었던 일 중 **누군가에게 말할 만한 것 하나**를 쓴다. 기준은 이거다: ' +
      '친구를 만나서 "야 오늘 이런 일 있었어" 라고 꺼낼 만한 일인가? ' +
      '예상과 달랐던 일, 웃겼던 일, 좀 짜증났던 일, 새로 알게 된 것, 남이 한 말 — 이런 게 사건이다. ' +
      '냉장고를 열고 두부를 굽고 설거지를 하는 것은 사건이 아니다. ' +
      '교훈으로 정리하거나 "오늘도 해냈다" 로 닫지는 않는다. 사건 자체가 재미면 그걸로 끝나도 된다.',
  },
  struggle: {
    label: '솔직한 어려움',
    prompt:
      '잘 안 됐던 일이나 흔들린 날을 솔직하게 쓰는 글. 변명이나 자기비하로 흐르지 않게. ' +
      '해결책을 제시하지 않아도 된다. 공감이 목적이니 속마음을 그대로 털어놓는 쪽이 낫다. ' +
      '마지막에 "다들 이럴 때 어떻게 해?" 처럼 슬쩍 물어도 좋다.',
  },
  tip: {
    label: '내가 써 본 방법',
    prompt:
      '내가 직접 해 보고 남은 방법 하나를 공유하는 글. 전문가처럼 단정하지 말고 ' +
      '"난 이렇게 했음" 정도로 한정한다. 효능·수치를 보장하지 않는다. ' +
      '"이거 알고 나서 편해졌음" 같은 발견의 느낌이 살면 좋다.',
  },
  progress: {
    label: '변화 기록',
    prompt:
      '전에는 안 됐는데 지금은 되는 것 하나를 쓴다. **뭐가 어떻게 달라졌는지 구체적으로** 쓴다 — ' +
      '전에는 이랬고 지금은 이렇다가 둘 다 있어야 한다. 숫자·거리·시간·횟수를 넣으면 좋다. ' +
      '자랑이 아니라 관찰로 쓰고 남과 비교하지 않는다. ' +
      // "영수증도 기록이었구나 싶었음" 같은 마무리가 여기서 나왔다.
      '사소한 변화에서 인생의 교훈을 끌어내려 하지 마라. 달라진 사실만 말하고 끝낸다.',
  },
} as const

export type PostAngle = keyof typeof ANGLES

/**
 * 결을 무작위로 고른다. 질문글은 참여 유도 목적이라 설정된 비율만큼 우선 뽑고,
 * 나머지를 다른 결에 균등 분배한다.
 */
export function pickAngle(questionRatio: number): PostAngle {
  if (Math.random() < questionRatio) return 'question'
  const rest: PostAngle[] = ['daily', 'struggle', 'tip', 'progress']
  return rest[Math.floor(Math.random() * rest.length)]
}

/* ── 프롬프트 ─────────────────────────────────────────────── */

/**
 * 최근 글 — 소재·문장 중복을 막기 위해 프롬프트에 넣는다.
 *
 * 거절된 글은 뺀다. 전에는 status 를 보지 않아 거절된 회사 이야기 7편이 "이 사람이 최근에
 * 올린 글" 로 계속 들어갔고, 모델은 그걸 근거로 퇴사한 인물을 출퇴근하는 사람으로 썼다.
 * 거절된 글은 recentRejections() 가 "쓰지 마라" 쪽 목록으로 따로 넘긴다.
 */
function recentTexts(limit = 12): string[] {
  return (
    getDb()
      .prepare(
        `SELECT text FROM posts
          WHERE type='post' AND text <> '' AND status <> 'rejected'
          ORDER BY COALESCE(published_at, created_at) DESC
          LIMIT ?`,
      )
      .all(limit) as { text: string }[]
  ).map((r) => r.text)
}

export type Rejection = { text: string; reason: string | null }

/**
 * 사람이 거절한 글과 그 사유. 프롬프트에 "이런 글은 쓰지 마라" 로 들어간다.
 *
 * 사유가 있는 것을 먼저, 최근 것을 먼저 고른다 — 사유가 모델에게 가장 쓸모 있는 신호고
 * (무엇이 문제였는지 말해 준다), 사유 없는 거절은 본문만으로 짐작하게 두는 것이다.
 */
function recentRejections(limit = 8): Rejection[] {
  return getDb()
    .prepare(
      `SELECT text, reject_reason AS reason FROM posts
        WHERE type='post' AND status='rejected' AND text <> ''
        ORDER BY (reject_reason IS NOT NULL) DESC, updated_at DESC
        LIMIT ?`,
    )
    .all(limit) as Rejection[]
}

/**
 * 이 글에 이모지를 넣을지 여부를 **코드에서** 정한다.
 *
 * 왜 모델에게 맡기지 않는가: "0~2개, 감정이 실리는 자리에" 라고 하면 세 글이 전부 🥹 로
 * 끝났고, "절반은 없어야 한다" 로 고치면 세 글이 전부 이모지 없이 나왔다. 모델은 한 번의
 * 호출 안에서 자기 빈도를 볼 수 없으니 매번 극단으로 간다. 확률은 우리가 굴리고 모델에는
 * 이번 글의 결론만 준다.
 *
 * 최근 글을 보고 확률을 낮추는 이유: 사용자 요청은 "이모티콘도 조금씩 더" 였다. 연속으로
 * 달렸으면 다음 글은 쉬어 가는 게 그 "조금씩" 에 맞는다.
 */
function wantsEmoji(recent: string[], base = 0.6): boolean {
  const EMOJI = /\p{Extended_Pictographic}/u
  const streak = recent.slice(0, 2).filter((t) => EMOJI.test(t)).length
  // 최근 2개에 연달아 있었으면 이번엔 쉬고, 하나였으면 확률을 낮춘다
  const p = streak >= 2 ? 0 : streak === 1 ? base / 2 : base
  return Math.random() < p
}

/**
 * 시스템 프롬프트.
 *
 * `kind` 로 게시물용과 답글용을 나눈다. 나누는 이유: 아래 "글의 요건"·"예시" 블록은
 * **게시물에만** 맞는 지시다. 120자 답글에 "사건이 있어야 한다", "빈 줄 덩어리 2~4개",
 * "구체적인 숫자를 넣어라" 를 걸면 답글이 작은 게시물처럼 길어진다. 답글에는 시(詩)를
 * 쓰지 말라는 최소 규칙만 남긴다.
 */
function systemPrompt(
  voice: VoiceKey = 'chat',
  emoji = false,
  kind: 'post' | 'reply' = 'post',
): string {
  const persona = getPersona()
  const forPost = kind === 'post'
  return [
    '너는 아래 인물로서 한국어 Threads(스레드) 게시물을 쓴다. AI 가 아니라 그 사람으로 쓴다.',
    '',
    '## 인물',
    personaPrompt(persona),
    '',
    `## 말투: ${VOICES[voice].label}`,
    VOICES[voice].prompt,
    '',
    '말투에서 지켜야 할 것:',
    VOICE_BANS,
    '',
    // 여기까지의 지시는 전부 "어떻게 말하나" 였다. "무슨 말을 하나" 를 요구하는 규칙이
    // 하나도 없었고, 그래서 장면만 예쁘게 나열하다 끝나는 글이 나왔다.
    // 사용자 지적: "이거는 대체 무슨말을 하려는건지도 모르겠어."
    ...(forPost ? postContentRules() : REPLY_CONTENT_RULES),
    '## 형식 규칙',
    ...(forPost ? postFormatRules() : []),
    // 이모지 지시와 개행 표기 규칙은 게시물·답글 공통이다.
    // 넣을지 말지는 wantsEmoji() 가 이미 정했다. 여기서는 "이번 글은 이렇게 해라" 만 준다.
    emoji
      ? '- **이번 글에는 이모지를 1개 넣는다.** 감정이 실제로 나오는 자리에 넣고, ' +
        '마지막 줄 끝에 습관처럼 붙이지는 않는다 — 문장 중간이 더 자연스러울 때가 많다. ' +
        '😂 😁 🙌 😭 🥹 🫠 처럼 사람들이 실제로 쓰는 것만 쓰고, ✨ 💫 🌿 같은 장식용은 ' +
        '홍보 계정처럼 보여서 쓰지 않는다.'
      : '- **이번 글에는 이모지를 넣지 않는다.** 감정은 "ㅋㅋ", ";;", ".." 같은 표기나 ' +
        '말투로 낸다.',
    '- 해시태그를 본문에 넣지 않는다.',
    '- 마케팅 말투, 구독 유도, "여러분~" 같은 방송 말투를 쓰지 않는다.',
    '- 줄바꿈은 실제 개행으로 넣는다. \\n 같은 문자를 그대로 쓰지 않는다.',
    '',
    ...(forPost ? POST_EXAMPLE : []),
    '## 금지',
    '- 의학적 효능·체중 감량 수치를 보장하는 표현',
    '- 특정 제품·브랜드를 먼저 언급하는 것',
    '- 남을 가르치거나 훈계하는 어조',
  ].join('\n')
}

/** 답글에 걸리는 최소 규칙. 게시물 요건(사건·숫자·덩어리)을 답글에 걸면 답글이 길어진다. */
const REPLY_CONTENT_RULES = [
  '## 쓰지 않는 것',
  '- 분위기·감각 묘사로 여운을 남기는 문장 ("기름 튀는 소리가 저녁 배경음" 류). 시를 쓰는 게 아니다.',
  '- 사소한 일에서 교훈이나 깨달음을 끌어내는 마무리.',
  '- 명사로 끝나는 조각을 늘어놓는 것.',
  '',
]

/** 게시물에만 걸리는 내용 요건. 답글에는 넣지 않는다. */
function postContentRules(): string[] {
  return [
    '## 글의 요건 (형식보다 이게 먼저다)',
    '**한 문장으로 요약할 수 있는 내용이 있어야 한다.** 쓰기 전에 스스로 물어라 — ' +
      '"이 글을 한 줄로 말하면 뭔데?" 답이 안 나오면 그 글은 쓰지 않는다.',
    '읽는 사람이 얻는 게 하나는 있어야 한다. 셋 중 하나면 된다:',
    '- 웃긴다 (예상 밖의 일, 내가 좀 웃겨진 순간)',
    '- 공감된다 (나도 저런다 싶은 구체적인 상황)',
    '- 새로 알았다 (해 보니 이랬다, 이런 게 있더라)',
    '',
    '**구체적인 사실을 넣어라.** 숫자, 시간, 가격, 누가 한 말, 브랜드 없는 물건 이름. ' +
      '"운동을 좀 했어" 가 아니라 "3km 뛰려다 1.8km 에서 걸었어" 다. ' +
      '구체적인 게 없으면 읽는 사람이 붙잡을 데가 없다.',
    '',
    // 퇴사한 인물이 회식·탕비실·회사 엘리베이터 이야기를 썼다. 인물 설명에 "퇴사" 가 있어도
    // 일상 소재를 고를 때 그 사실을 대조하지 않는다 → 소재 선택 단계의 규칙으로 못 박는다.
    '**소재는 인물의 현재 상황 안에서만 고른다.** "인물" 항목의 직업·배경에 적힌 지금 상태가 ' +
      '이 사람의 하루를 정한다. 그 하루에 없는 장면은 쓰지 않는다 — 예컨대 퇴사한 사람에게는 ' +
      '출근·퇴근·회사·사무실·회식·탕비실·팀 동료·상사가 없다. 소재를 정하기 전에 ' +
      '"이 사람이 지금 실제로 이런 하루를 보내나?" 를 먼저 확인하라.',
    '',
    // 아래 목록은 전부 실제로 나온 글에서 뽑았다. 규칙으로만 막으면 또 나온다.
    '### 절대 쓰지 않는 글 (AI 가 쓴 것처럼 읽히는 것들)',
    '- **장면만 늘어놓고 끝나는 글.** 냉장고를 열고, 서서 보다가, 두부를 굽고, 문을 다시 ' +
      '열었다 — 이건 무슨 말을 하려는 글인지 알 수 없다. 아무 일도 일어나지 않았기 때문이다.',
    '- **감각·분위기 묘사로 여운을 남기는 글.** "기름 튀는 소리가 오늘 저녁 배경음", ' +
      '"찬 바람 나오는 소리랑 냉장고 조명 하나" — 시를 쓰는 게 아니다.',
    '- **사소한 것에서 억지로 의미를 찾는 마무리.** "영수증도 기록이었구나 싶었음", ' +
      '"이런 게 하나씩 눈에 띄면 좀 안심돼", "빈자리 하나 생긴 게 눈에 들어오네" 같은 ' +
      '깨달음 투의 닫는 문장은 쓰지 않는다. 그냥 있었던 일에서 끝내라.',
    '- **아무 일도 안 일어나는 글.** 문을 열고 서 있다가 뭘 만들어 먹은 건 사건이 아니다. ' +
      '예상과 다른 일이 생겼거나, 남이 뭘 했거나, 내가 뭘 잘못했거나 해야 사건이다.',
    '',
  ]
}

/** 게시물 본문의 형식 규칙 (길이·줄 나누기·덩어리). 답글에는 걸지 않는다. */
function postFormatRules(): string[] {
  return [
    `- 본문은 ${TEXT_LIMIT}자 이하. 실제로는 120~300자가 가장 잘 읽힌다.`,
    // 스레드는 좁은 화면에서 읽는다. 문단 단위로만 끊으면 문단 하나가 통째로 벽이 된다.
    // "문단 1~3개" 라고만 했더니 실제로 그렇게 나왔다 → 줄 단위 규칙을 따로 준다.
    '- **한 줄은 짧게 쓴다.** 한 줄에 한 호흡, 길어도 40자 안쪽이다. ' +
      '**첫 줄도 예외가 아니다** — 첫 줄이 길면 그 자리에서 넘긴다. ' +
      '문장이 완전히 끝나지 않아도 의미가 끊기는 자리에서 개행한다.',
    '- 개행을 넣는 자리: 화제가 바뀌는 곳, 시간이 넘어가는 곳("근데", "그래서", "요즘은"), ' +
      '한 박자 쉬어야 하는 곳. 접속사나 조사 뒤에서 끊어도 자연스럽다.',
    '- 빈 줄로 묶은 덩어리를 2~4개 둔다. 그 안에서도 위처럼 줄을 나눈다.',
    '- 선택지·목록을 낼 때는 **항목마다 개행한다.** 한 줄에 몰아 쓰지 않는다.',
  ]
}

// 규칙만으로는 안 지켜진다. **나쁜 글 / 좋은 글**을 나란히 보여 준다.
// 예시 자체가 "사건이 있는 글" 이어야 한다 — 예시가 분위기 글이면 그걸 따라 쓴다.
const POST_EXAMPLE = [
  '## 예시',
    '이렇게 쓰지 않는다 (아무 일도 안 일어나고, 줄도 길다):',
    '「퇴근하고 냉장고 열었는데 어제 사둔 두부가 뒤쪽에 그대로. 한참 서서 문만 열고 있었어. ' +
      '결국 두부 꺼내서 팬에 그냥 구웠음. 기름 튀는 소리가 오늘 저녁 배경음.」',
    '→ 무슨 말을 하려는 글인지 알 수 없다. 사건이 없고 묘사만 있다.',
    '',
    '이렇게 쓴다 (사건이 있고, 호흡대로 끊음):',
    '「퇴근하고 두부 부쳐 먹으려고 냉장고 열었는데',
    '두부가 없어.',
    '분명 어제 사왔는데.',
    '',
    '한참 찾다가 결국 라면 끓였고',
    '먹고 나서 장바구니 그대로 현관에 있는 걸 봤어;;',
    '두부는 거기 들어 있었음ㅋㅋ',
    '',
  '냉장고에 넣은 기억까지 있는 게 제일 무서워..」',
  '→ 예상과 다른 일이 일어나고, 내가 좀 웃겨졌다. 한 줄 요약이 된다.',
  '',
]

/**
 * 최근 글을 프롬프트에 넣을 때 쓰는 발췌.
 *
 * 앞에서 자르지 않고 **앞뒤를 남기고 가운데를 접는다.** 앞 120자만 넣었을 때 세 글이
 * 연달아 같은 이모지로 끝나는 일이 있었다 — 끝맺음이 잘려 나가 모델이 자기가 뭘 반복하는지
 * 볼 수 없었다. 시작 문장과 끝맺음이 둘 다 반복을 피해야 하는 지점이다.
 */
function excerpt(text: string, head = 90, tail = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  if (chars.length <= head + tail) return flat
  return `${chars.slice(0, head).join('')} … ${chars.slice(-tail).join('')}`
}

function userPrompt(opts: {
  angle: PostAngle
  recent: string[]
  rejected: Rejection[]
  hasMedia: boolean
  mediaKind?: 'image' | 'video'
  extraInstruction?: string
}): string {
  const parts: string[] = []
  parts.push(`## 이번 글의 결: ${ANGLES[opts.angle].label}`)
  parts.push(ANGLES[opts.angle].prompt)

  if (opts.hasMedia) {
    parts.push('')
    if (opts.mediaKind === 'video') {
      parts.push(
        '## 첨부: 영상 1개',
        '영상이 함께 올라간다. 영상 내용을 볼 수는 없으니, 영상을 설명하려 하지 말고 ' +
          '그 장면을 찍게 된 맥락이나 그때의 생각을 쓴다. "영상 보세요" 같은 안내는 넣지 않는다.',
      )
    } else {
      parts.push(
        '## 첨부: 아래 이미지',
        '함께 올라갈 실제 사진이다. **사진에 보이는 것과 이어지는 글**을 쓴다. ' +
          '사진을 그대로 묘사("~가 있다")하지 말고, 그 장면에서 시작해 내 이야기로 넘어간다. ' +
          // 사진이 붙으면 묘사로만 채우려는 경향이 강하다. 사진은 이미 보이니 설명이 필요 없다.
          '사진이 이미 보여 주는 것을 글로 다시 설명하지 마라 — 사진에 안 나오는 이야기를 써라. ' +
          '무슨 일이 있었는지, 왜 찍었는지, 그때 뭐가 예상과 달랐는지.',
      )
    }
  }

  if (opts.recent.length) {
    parts.push(
      '',
      '## 최근에 올린 글 (소재·표현·시작 문장·끝맺음을 반복하지 마라)',
      ...opts.recent.map((t, i) => `${i + 1}. ${excerpt(t)}`),
      '',
      '위 글들과 **다른 소재**를 골라라. 같은 소재라면 전혀 다른 각도로 접근해라.',
      '끝맺음도 겹치지 않게 해라 — 최근 글들이 같은 형태의 질문이나 같은 문장 구조로 ' +
        '끝나고 있으면 이번 글은 다르게 닫아라.',
    )
  }

  if (opts.rejected.length) {
    parts.push(
      '',
      '## 사람이 거절한 글 (이런 글은 쓰지 마라)',
      '아래는 이 계정 주인이 읽고 **올리지 않기로 한** 글이다. 사유가 적힌 것은 그 사유가 ' +
        '이 인물에 대한 정확한 사실이니 앞으로 모든 글에 적용하라. 사유가 없는 것은 본문에서 ' +
        '무엇이 문제였을지 짐작해 같은 종류의 글을 피하라.',
      ...opts.rejected.map(
        (r, i) => `${i + 1}. ${excerpt(r.text, 70, 40)}` + (r.reason ? `\n   → 사유: ${r.reason}` : ''),
      ),
    )
  }

  if (opts.extraInstruction) {
    parts.push('', '## 추가 지시 (최우선으로 반영)', opts.extraInstruction)
  }

  parts.push(
    '',
    '## 쓰는 순서',
    '1. 먼저 `point` 에 이 글의 한 줄 요약을 쓴다. **사건이 담긴 한 문장**이어야 한다. ' +
      '분위기나 상황만 적히면 그 소재를 버리고 다른 소재로 바꿔라.',
    '2. 그 다음 `text` 에 본문을 쓴다. point 에 적은 그 이야기를 쓴다.',
    '3. `topic_tag` 은 이 글의 주제를 나타내는 한국어 낱말 하나로 낸다 (예: 아침루틴, 홈트, 식단기록). ' +
      '마침표(.)와 앰퍼샌드(&)는 쓸 수 없고 50자 이하다. 해시 기호(#)는 붙이지 않는다.',
  )
  return parts.join('\n')
}

/* ── 응답 스키마 ─────────────────────────────────────────── */

const DraftResult = z.object({
  /**
   * 본문보다 **먼저** 채우게 하는 필드. 순서가 요점이다 — 도구 인자를 위에서 아래로
   * 채우므로, 한 줄 요약을 먼저 쓰게 하면 그것이 본문의 방향을 잡는다. 나중에 요약하게
   * 하면 이미 쓴 분위기 글에 사후 설명을 붙일 뿐이다.
   */
  point: z.string().min(1),
  text: z.string().min(1),
  topic_tag: z.string().min(1),
  alt_texts: z.array(z.string()).optional(),
})
type DraftResult = z.infer<typeof DraftResult>

function draftJsonSchema(imageCount: number) {
  const props: Record<string, unknown> = {
    // properties 순서 = 모델이 채우는 순서. point 를 맨 앞에 두는 것이 의도다.
    point: {
      type: 'string',
      description:
        '본문을 쓰기 전에 먼저 채운다. 이 글을 한 문장으로 말하면 무엇인가? ' +
        '예: "두부 사놓고 못 찾아서 라면 끓였는데 장바구니에 그대로 있었다". ' +
        '"냉장고를 열고 저녁을 준비하는 장면" 처럼 분위기만 적으면 안 된다 — 사건을 적어라. ' +
        '여기에 쓸 말이 없으면 글 소재를 바꿔라.',
    },
    text: {
      type: 'string',
      description:
        `게시물 본문. ${TEXT_LIMIT}자 이하. 해시태그를 넣지 않는다. ` +
        'point 에 적은 그 이야기를 쓴다.',
    },
    topic_tag: {
      type: 'string',
      description: '주제 태그 한 낱말. 마침표(.)·앰퍼샌드(&) 불가, 50자 이하, # 없이.',
    },
  }
  if (imageCount > 0) {
    props.alt_texts = {
      type: 'array',
      items: { type: 'string' },
      description: `각 이미지의 대체 텍스트(시각장애인용 설명). 이미지 순서대로 ${imageCount}개.`,
    }
  }
  return {
    type: 'object' as const,
    properties: props,
    required: ['point', 'text', 'topic_tag'],
  }
}

/* ── 후처리: 코드가 규칙을 최종 보증한다 ────────────────────── */

/** 태그를 Threads 규칙에 맞게 고친다. 고칠 수 없으면 null (태그 없이 게시). */
export function sanitizeTopicTag(raw: string | null | undefined): string | null {
  if (!raw) return null
  // 모델이 습관적으로 붙이는 # 과 공백을 먼저 떼고, 금지 문자를 제거한다
  let t = raw.trim().replace(/^#+/, '').replace(/[.&]/g, '').trim()
  if (t.length > 50) t = t.slice(0, 50).trim()
  return validateTopicTag(t) === null && t.length > 0 ? t : null
}

/**
 * 본문을 500자 안으로 맞춘다. 문장 경계에서 자르고, 경계가 없으면 그냥 자른다.
 * 잘라내면 true 를 함께 돌려줘서 호출자가 로그에 남길 수 있게 한다.
 */
export function fitText(raw: string): { text: string; trimmed: boolean } {
  // 모델이 리터럴 "\n" 을 문자로 뱉는 경우가 있어 실제 개행으로 되돌린다
  const text = raw.replace(/\\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if ([...text].length <= TEXT_LIMIT) return { text, trimmed: false }

  const chars = [...text]
  const window = chars.slice(0, TEXT_LIMIT).join('')
  // 마지막 문장 종결부에서 자른다 (물음표를 살리는 게 질문글에 특히 중요하다)
  const cut = Math.max(
    window.lastIndexOf('. '),
    window.lastIndexOf('.\n'),
    window.lastIndexOf('?'),
    window.lastIndexOf('!'),
    window.lastIndexOf('다.'),
    window.lastIndexOf('요.'),
  )
  const out = cut > TEXT_LIMIT * 0.5 ? window.slice(0, cut + 1) : window
  return { text: out.trim(), trimmed: true }
}

/* ── 비전 입력 ───────────────────────────────────────────── */

/**
 * 이미지를 비전 입력으로 만든다. **768px JPEG 로 줄여서 보낸다** —
 * 원본(수 MB)을 그대로 넣으면 입력 토큰과 지연만 늘고 글 품질은 달라지지 않는다.
 */
async function toVisionInput(filePath: string): Promise<ImageInput | null> {
  try {
    const buf = await sharp(filePath)
      .rotate()
      .resize({ width: 768, withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer()
    return { base64: buf.toString('base64'), mediaType: 'image/jpeg' }
  } catch (e) {
    logWarn('generator', `이미지를 비전 입력으로 변환하지 못했습니다`, { filePath, error: e })
    return null
  }
}

/** 변형본이 있으면 그것을 본다 — 실제로 게시될 이미지가 변형본이기 때문이다. */
async function visionInputsFor(assets: { path: string; kind: string }[]): Promise<ImageInput[]> {
  const out: ImageInput[] = []
  for (const a of assets) {
    if (a.kind !== 'image') continue
    const generated = await variationPath(a.path)
    const target = generated ?? a.path
    if (!(await fs.stat(target).catch(() => null))) continue
    const input = await toVisionInput(target)
    if (input) out.push(input)
  }
  return out
}

/* ── 목업 (키가 없을 때) ─────────────────────────────────── */

/**
 * Claude 키가 없어도 파이프라인 전체를 돌려볼 수 있게 하는 대체 문구.
 * **게시용이 아니다** — 승인 큐에서 사람이 보고 고치거나 거절하도록 표시를 남긴다.
 */
function mockDraft(angle: PostAngle, hasMedia: boolean): DraftResult {
  return {
    point: '[목업] 이 글의 한 줄 요약이 들어갈 자리입니다.',
    text:
      `[목업] ${ANGLES[angle].label} 결의 글이 들어갈 자리입니다.` +
      (hasMedia ? ' 첨부된 사진과 이어지는 내용이 됩니다.' : '') +
      '\n\nClaude 키를 설정하면 실제 문장이 생성됩니다.',
    topic_tag: '목업',
  }
}

/* ── 핵심: 초안 텍스트 생성 ──────────────────────────────── */

export type GenerateTextResult = {
  text: string
  topic_tag: string | null
  /** 모델이 본문을 쓰기 전에 스스로 적은 한 줄 요약. 승인 화면에서 사람이 본다. */
  point: string | null
  alt_texts: string[]
  angle: PostAngle
  voice: VoiceKey
  /** 목업으로 채웠는지 — UI 가 경고를 띄운다 */
  mocked: boolean
}

/**
 * 본문 하나를 생성한다. 미디어가 있으면 비전으로 사진을 보고 쓴다.
 *
 * 길이 초과는 **재요청 1회 → 그래도 넘으면 절단** 순으로 처리한다.
 * (Bedrock 에 strict 스키마가 없어 길이를 API 로 강제할 방법이 없다.)
 */
export async function generateDraftText(opts: {
  angle?: PostAngle
  /** 안 주면 결(angle)과 첨부 사진 유무를 보고 자동으로 고른다. */
  voice?: VoiceKey
  assets?: { path: string; kind: string }[]
  mediaKind?: 'image' | 'video'
  extraInstruction?: string
}): Promise<GenerateTextResult> {
  const settings = getSettings()
  const angle = opts.angle ?? pickAngle(settings.question_post_ratio)
  const assets = opts.assets ?? []
  const hasMedia = assets.length > 0 || opts.mediaKind === 'video'
  const voice = opts.voice ?? pickVoice(angle, assets.some((a) => a.kind === 'image'))

  if (!isClaudeConfigured()) {
    const m = mockDraft(angle, hasMedia)
    return { ...m, alt_texts: [], angle, voice, mocked: true }
  }


  const images = await visionInputsFor(assets)
  const schema = draftJsonSchema(images.length)
  const recent = recentTexts()
  const rejected = recentRejections()
  // 이모지 빈도는 최근 글을 보고 코드가 정한다 — 모델에게 맡기면 전부 넣거나 전부 뺀다
  const system = systemPrompt(voice, wantsEmoji(recent))

  const ask = (extra?: string) =>
    withRetry(() =>
      generateStructured(
        userPrompt({
          angle,
          recent,
          rejected,
          hasMedia,
          mediaKind: opts.mediaKind ?? (assets[0]?.kind as 'image' | 'video' | undefined),
          extraInstruction: [opts.extraInstruction, extra].filter(Boolean).join('\n'),
        }),
        schema,
        DraftResult,
        {
          system,
          images,
          toolName: 'write_post',
          toolDescription: '작성한 게시물 본문과 주제 태그를 반환한다.',
          maxTokens: 4096,
        },
      ),
    )

  let result = await ask()
  let fitted = fitText(result.text)

  // 1회 재요청: 길이 초과는 잘라내면 문장이 끊기므로 먼저 모델에게 다시 시킨다
  if (fitted.trimmed) {
    logWarn('generator', `본문이 ${TEXT_LIMIT}자를 넘어 재생성합니다`, {
      length: [...result.text].length,
    })
    try {
      result = await ask(
        `직전 시도가 ${[...result.text].length}자로 너무 길었다. ` +
          `이번에는 반드시 250자 이내로, 핵심만 남겨 다시 써라.`,
      )
      fitted = fitText(result.text)
    } catch (e) {
      // 재생성 실패는 치명적이지 않다 — 첫 결과를 잘라 쓴다
      logWarn('generator', '재생성 실패, 첫 결과를 잘라 씁니다', { error: e })
    }
  }
  if (fitted.trimmed) {
    logWarn('generator', '본문을 문장 경계에서 잘랐습니다', { length: [...fitted.text].length })
  }

  const tag = sanitizeTopicTag(result.topic_tag)
  if (result.topic_tag && !tag) {
    logWarn('generator', `topic_tag 를 쓸 수 없어 비웁니다: ${result.topic_tag}`)
  }

  return {
    text: fitted.text,
    topic_tag: tag,
    point: result.point.trim() || null,
    alt_texts: (result.alt_texts ?? []).slice(0, images.length),
    angle,
    voice,
    mocked: false,
  }
}

/* ── 미디어 구성 결정 ───────────────────────────────────── */

/** 이 글에 무엇을 붙일지. 'auto' 는 설정 확률 + inbox 재고를 보고 정한다. */
export type MediaPlan = 'auto' | 'none' | 'video' | 1 | 2 | 3

/**
 * `auto` 를 실제 구성으로 바꾼다.
 *
 * **inbox 재고를 먼저 본다** — 사진이 없는데 이미지 글로 정하면 텍스트 전용으로 떨어지고,
 * 그러면 "사진과 이어지는 글" 프롬프트가 헛돌게 된다. 재고를 보고 정하면 그 낭비가 없다.
 * 캐러셀(2~3장)은 재고를 빨리 소진하므로 여유가 있을 때만 고른다.
 */
export function resolveMediaPlan(plan: MediaPlan): 'none' | 'video' | 1 | 2 | 3 {
  if (plan !== 'auto') return plan

  // 검사를 통과한 것만 센다 — 검사 대기·격리된 사진을 재고로 세면 이미지 글로 정한 뒤
  // 배정에서 빈손으로 돌아와 텍스트 전용으로 떨어진다
  const usable = listUsableAssets()
  const images = usable.filter((a) => a.kind === 'image').length
  const videos = usable.filter((a) => a.kind === 'video').length
  const settings = getSettings()

  if (Math.random() >= settings.media_post_ratio) return 'none'
  // 비디오는 귀한 자원이라 있을 때 낮은 확률로만 쓴다 (사진 글이 꾸준한 편이 낫다)
  if (videos > 0 && Math.random() < 0.25) return 'video'
  if (images === 0) return 'none'
  // 캐러셀은 재고가 넉넉할 때만 — 사진 한 장씩 오래 쓰는 편이 계정 운영에 유리하다
  if (images >= 5 && Math.random() < 0.3) return images >= 6 ? 3 : 2
  return 1
}

/* ── 게시물 단위 생성 ───────────────────────────────────── */

export type GenerateOutcome =
  | { ok: true; postId: number; mocked: boolean; angle: PostAngle; voice: VoiceKey }
  | { ok: false; error: string }

/**
 * 새 초안을 하나 만든다 (수동 "AI 생성" 버튼과 스케줄러가 함께 쓴다).
 *
 * 순서가 중요하다: **먼저 빈 초안을 만들어 id 를 얻고**(미디어 예약이 post_id 를 요구한다)
 * → 자산 예약 → 생성 → 본문 채우기. 중간에 실패하면 예약을 풀고 빈 초안을 지운다.
 * 안 그러면 사진이 'reserved' 로 묶여 다시 쓰이지 않는다.
 */
export async function generateNewPost(
  opts: {
    angle?: PostAngle
    /** 안 주면 결과 사진 유무를 보고 자동으로 고른다. */
    voice?: VoiceKey
    /** 기본 'none' (텍스트 전용). 스케줄러는 'auto' 를 쓴다. */
    media?: MediaPlan
    extraInstruction?: string
    scheduledAt?: string | null
    forceStatus?: 'pending' | 'approved' | 'draft'
    /**
     * daily-planner 가 미리 만들어 둔 빈 예약 슬롯의 id.
     * 주면 새 레코드를 만들지 않고 그 슬롯을 채운다 — 예약 시각과 홈 타임라인의
     * "아직 생성 전 슬롯" 표시가 그대로 유지되고, 실패해도 슬롯이 사라지지 않아
     * 스케줄러가 attempt_count 로 재시도를 셀 수 있다.
     */
    slotPostId?: number
  } = {},
): Promise<GenerateOutcome> {
  const plan = resolveMediaPlan(opts.media ?? 'none')
  const wantVideo = plan === 'video'
  const wantImages = typeof plan === 'number' ? plan : 0

  // 1) 빈 초안 — 미디어 예약에 post_id 가 필요하다. 사람 눈에 띄지 않게 draft 로 둔다.
  const slotId = opts.slotPostId
  let postId: number
  if (slotId === undefined) {
    const created = createDraft(
      { type: 'post', text: '', media_type: 'TEXT', scheduled_at: opts.scheduledAt ?? null },
      { forceStatus: 'draft', allowEmpty: true },
    )
    if (!created.ok) return { ok: false, error: created.error }
    postId = created.id
  } else {
    const slot = getPost(slotId)
    if (!slot) return { ok: false, error: '예약 슬롯을 찾을 수 없습니다.' }
    if (slot.status !== 'draft') {
      return { ok: false, error: `초안 상태가 아닌 글은 채울 수 없습니다 (${slot.status}).` }
    }
    postId = slotId
  }

  let assets: MediaAssetRow[] = []
  try {
    // 2) 미디어 예약
    if (wantVideo) assets = reserveAssets(postId, 1, 'video')
    else if (wantImages > 0) assets = reserveAssets(postId, wantImages, 'image')

    if ((wantVideo || wantImages > 0) && assets.length === 0) {
      logInfo('generator', '쓸 수 있는 미디어가 없어 텍스트 전용으로 생성합니다', { postId })
    }

    // 3) 본문 생성
    const gen = await generateDraftText({
      angle: opts.angle,
      voice: opts.voice,
      assets,
      mediaKind: wantVideo ? 'video' : undefined,
      extraInstruction: opts.extraInstruction,
    })

    // 4) 미디어 연결 + 본문 확정
    const mediaType: MediaType =
      assets.length === 0
        ? 'TEXT'
        : assets[0].kind === 'video'
          ? 'VIDEO'
          : assets.length > 1
            ? 'CAROUSEL'
            : 'IMAGE'

    if (assets.length > 0) {
      await attachToPost(postId, assets, gen.alt_texts)
    }

    const settings = getSettings()
    const status = opts.forceStatus ?? (settings.auto_publish ? 'approved' : 'pending')
    getDb()
      .prepare(
        `UPDATE posts
            SET text=@text, topic_tag=@topic_tag, media_type=@media_type,
                angle=@angle, voice=@voice, point=@point,
                generated_by=@generated_by, status=@status,
                updated_at=${SQL_NOW}
          WHERE id=@id`,
      )
      .run({
        id: postId,
        text: gen.text,
        topic_tag: gen.topic_tag,
        media_type: mediaType,
        angle: gen.angle,
        voice: gen.voice,
        point: gen.point,
        generated_by: gen.mocked ? 'mock' : 'ai',
        status,
      })

    logInfo(
      'generator',
      `초안 생성 #${postId} (${ANGLES[gen.angle].label} · ${VOICES[gen.voice].label}, ${mediaType})`,
      { mocked: gen.mocked, media: assets.length, length: [...gen.text].length },
    )
    return { ok: true, postId, mocked: gen.mocked, angle: gen.angle, voice: gen.voice }
  } catch (e) {
    // 예약한 사진을 반드시 되돌린다 — 안 그러면 영구히 묶인다
    releaseAssets(postId)
    // 예약 슬롯은 남긴다: 스케줄러가 attempt_count 로 재시도를 세고, 예약 시각 정보도
    // 슬롯에만 있다. 우리가 방금 만든 임시 초안일 때만 지운다.
    if (slotId === undefined) deleteDraft(postId)
    const error =
      e instanceof ClaudeNotConfiguredError
        ? e.message
        : e instanceof Error
          ? e.message
          : String(e)
    logWarn('generator', `초안 생성 실패 — 되돌렸습니다: ${error}`, { postId })
    return { ok: false, error }
  }
}

/**
 * 이미 있는 초안의 본문을 (다시) 생성한다.
 *
 * 스케줄러가 만든 빈 예약 슬롯을 채우는 경로이기도 하고, 승인 큐에서
 * "다시 생성" 을 누르는 경로이기도 하다. 이미 붙어 있는 미디어를 그대로 보고 쓴다.
 */
export async function regeneratePost(
  postId: number,
  opts: { angle?: PostAngle; voice?: VoiceKey; extraInstruction?: string } = {},
): Promise<GenerateOutcome> {
  const post = getPost(postId)
  if (!post) return { ok: false, error: '게시물을 찾을 수 없습니다.' }
  if (post.status === 'published' || post.status === 'publishing') {
    return { ok: false, error: '이미 게시된 글은 다시 생성할 수 없습니다.' }
  }

  const media = getPostMedia(postId)
  try {
    const gen = await generateDraftText({
      angle: opts.angle ?? (post.angle as PostAngle | null) ?? undefined,
      // 말투를 바꾸려고 "다시 생성" 을 누르는 경우가 있으니, 새로 지정한 값이 있으면
      // 그것을 쓰고 없을 때만 기존 글의 말투를 유지한다.
      voice: opts.voice ?? (isVoiceKey(post.voice) ? post.voice : undefined),
      assets: media.map((m) => ({ path: m.generated_path ?? m.local_path, kind: m.kind })),
      mediaKind: media[0]?.kind,
      extraInstruction: opts.extraInstruction,
    })

    // alt_text 도 새로 받았으면 갱신한다 (사진을 다시 보고 쓴 설명이므로 더 정확하다)
    if (gen.alt_texts.length) {
      const stmt = getDb().prepare('UPDATE post_media SET alt_text=? WHERE id=?')
      const images = media.filter((m) => m.kind === 'image')
      getDb().transaction(() => {
        images.forEach((m, i) => {
          if (gen.alt_texts[i]) stmt.run(gen.alt_texts[i], m.id)
        })
      })()
    }

    // 상태는 건드리지 않는다 — 승인 큐에 있던 글이 갑자기 approved 로 튀면 안 된다.
    getDb()
      .prepare(
        `UPDATE posts
            SET text=@text, topic_tag=@topic_tag, angle=@angle, voice=@voice,
                point=@point, generated_by=@generated_by, updated_at=${SQL_NOW}
          WHERE id=@id`,
      )
      .run({
        id: postId,
        text: gen.text,
        topic_tag: gen.topic_tag,
        angle: gen.angle,
        voice: gen.voice,
        point: gen.point,
        generated_by: gen.mocked ? 'mock' : 'ai',
      })

    logInfo(
      'generator',
      `본문 재생성 #${postId} (${ANGLES[gen.angle].label} · ${VOICES[gen.voice].label})`,
      { mocked: gen.mocked, length: [...gen.text].length },
    )
    return { ok: true, postId, mocked: gen.mocked, angle: gen.angle, voice: gen.voice }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    logWarn('generator', `본문 재생성 실패 #${postId}: ${error}`)
    return { ok: false, error }
  }
}

/* ── 이어쓰기 ───────────────────────────────────────────── */

/**
 * 내 게시물에 이어붙일 다음 글을 생성한다 (self_thread).
 *
 * 원글을 반복 요약하지 않게 하는 것이 요점이다 — 스레드 이어쓰기는
 * "같은 말 다시" 가 되면 오히려 인상이 나빠진다.
 */
export async function generateSelfThreadText(
  parentPostId: number,
): Promise<{ ok: true; text: string; mocked: boolean } | { ok: false; error: string }> {
  const parent = getPost(parentPostId)
  if (!parent) return { ok: false, error: '원글을 찾을 수 없습니다.' }
  if (!parent.threads_media_id) {
    return { ok: false, error: '아직 게시되지 않은 글에는 이어쓸 수 없습니다.' }
  }

  if (!isClaudeConfigured()) {
    return { ok: true, text: '[목업] 원글에 이어지는 두 번째 글이 들어갈 자리입니다.', mocked: true }
  }

  const Schema = z.object({ text: z.string().min(1) })
  try {
    const res = await withRetry(() =>
      generateStructured(
        [
          '## 원글 (내가 방금 올린 글)',
          parent.text,
          '',
          '## 할 일',
          '이 글에 **이어서** 붙일 다음 글을 쓴다. 스레드의 두 번째 조각이다.',
          '- 원글을 요약하거나 반복하지 않는다. 읽는 사람은 방금 원글을 읽었다.',
          '- 원글에서 일부러 안 쓴 뒷이야기, 구체적인 장면, 혹은 솔직한 덧말을 더한다.',
          '- 200자 이내. 원글보다 짧게.',
          '- 원글이 질문으로 끝났다면 답을 대신 말해 버리지 말고, 내 경우를 덧붙이는 정도로만 쓴다.',
          '- 원글과 같은 말투로 이어 쓴다. 원글이 반말이면 반말로, 음체면 음체로.',
        ].join('\n'),
        {
          type: 'object',
          properties: { text: { type: 'string', description: '이어쓸 본문. 200자 이내.' } },
          required: ['text'],
        },
        Schema,
        {
          // 원글의 말투를 그대로 이어야 하므로 원글에 기록된 voice 를 쓴다.
          // 이모지는 최근 글(원글 포함)을 보고 정한다 — 원글에 이미 있으면 이어글에는 잘 안 붙는다.
          system: systemPrompt(
            isVoiceKey(parent.voice) ? parent.voice : 'chat',
            wantsEmoji(recentTexts(), 0.4),
          ),
          toolName: 'write_thread',
          toolDescription: '원글에 이어붙일 본문을 반환한다.',
          maxTokens: 3000,
        },
      ),
    )
    return { ok: true, text: fitText(res.text).text, mocked: false }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/* ── 받은 답글에 대한 답글 ───────────────────────────────── */

export type ReplyDraftInput = {
  /** 내 원글 본문 — 무슨 글에 달린 답글인지 알아야 맥락이 맞는다 */
  rootText: string
  /** 상대가 쓴 답글 */
  replyText: string
  /** 비공개 계정이면 null */
  authorUsername: string | null
  /**
   * 같은 대화에서 이미 주고받은 말들 (오래된 것부터).
   * 없으면 첫 답글이다. 이게 없으면 두 번째 답글에서 같은 되질문을 또 하게 된다.
   */
  history?: { from: 'me' | 'them'; text: string }[]
}

/**
 * 받은 답글에 달 답글을 생성한다.
 *
 * 형식을 **"공감/답변 1문장 + 되질문 1개"** 로 고정한다. 이유:
 * 대화가 한 번 주고받고 끝나면 노출이 늘지 않는다. 상대가 다시 답할 이유를 남기는 것이
 * 이 기능의 목적이고, 그건 프롬프트에서 강제해야 실제로 지켜진다.
 *
 * 답글은 짧아야 한다 — 원글보다 긴 답글은 대화가 아니라 연설로 읽힌다.
 */
export async function generateReplyText(
  input: ReplyDraftInput,
): Promise<{ ok: true; text: string; mocked: boolean } | { ok: false; error: string }> {
  const reply = input.replyText.trim()
  if (!reply) return { ok: false, error: '답글 본문이 비어 있어 답할 내용이 없습니다.' }

  if (!isClaudeConfigured()) {
    return {
      ok: true,
      text: '[목업] 공감 한마디와 되질문이 들어갈 자리입니다. 어떤 쪽이 제일 어려우셨어요?',
      mocked: true,
    }
  }

  const who = input.authorUsername ? `@${input.authorUsername}` : '이름을 알 수 없는 분'
  const parts: string[] = [
    '## 내가 올린 원글',
    input.rootText.replace(/\s+/g, ' ').slice(0, 600) || '(본문 없음)',
    '',
    `## ${who} 이 남긴 답글`,
    reply.slice(0, 600),
  ]

  if (input.history?.length) {
    parts.push(
      '',
      '## 이미 주고받은 말 (오래된 것부터)',
      ...input.history
        .slice(-6)
        .map((h) => `- ${h.from === 'me' ? '나' : '상대'}: ${h.text.replace(/\s+/g, ' ').slice(0, 160)}`),
      '',
      '위에서 이미 한 질문을 **다시 묻지 마라.** 대화가 한 걸음 나아가야 한다.',
    )
  }

  parts.push(
    '',
    '## 할 일',
    '이 답글에 달 내 답글을 쓴다. 반드시 이 두 조각으로만 구성한다:',
    '1. 상대 말을 받는 문장 1개 — 공감이거나, 물어본 것에 대한 내 경험 기반 답.',
    '2. 되질문 1개 — 상대가 자기 이야기를 더 하게 만드는 질문. 예/아니오로 끝나지 않게.',
    '',
    '규칙:',
    '- 120자 이내. 짧을수록 좋다. 두 문장이면 충분하다.',
    '- 되질문은 반드시 1개. 두 개 이상 묻지 않는다 (답하기 부담스러워진다).',
    '- 상대 말을 그대로 되풀이하지 않는다. "맞아 나도 그래" 로만 끝내지 않는다.',
    '- 조언하거나 가르치지 않는다. 내 경험으로만 말한다.',
    '- 상대가 칭찬만 남겼다면(예: "멋져요"), 고맙다는 말 뒤에 그 사람 이야기를 묻는다.',
    '- 상대가 부정적이거나 시비를 거는 말이면, 반박하지 말고 담백하게 받고 대화를 닫는 ' +
      '한 문장으로 끝낸다. 이 경우에만 되질문을 생략해도 된다.',
    '',
    '말투:',
    '- **상대가 쓴 말투에 맞춘다.** 상대가 존댓말이면 존댓말로, 반말이면 반말로 답한다. ' +
      '이것만은 위의 말투 지시보다 우선한다 — 반말로 온 답글에 존댓말로 답하면 거리를 두는 것처럼 ' +
      '읽히고, 존댓말로 온 답글에 반말로 답하면 무례하게 읽힌다.',
    '- 상대가 반말이면 해체(-어/-아/-네/-더라/-거든)로 쓴다. 해라체("-다")는 쓰지 않는다.',
    '- 해시태그는 넣지 않는다.',
  )

  const Schema = z.object({ text: z.string().min(1) })
  try {
    const res = await withRetry(() =>
      generateStructured(
        parts.join('\n'),
        {
          type: 'object',
          properties: {
            text: { type: 'string', description: '답글 본문. 120자 이내, 되질문 1개 포함.' },
          },
          required: ['text'],
        },
        Schema,
        {
          // 대화이므로 chat(친구에게 말하듯)을 바탕으로 두고, 위 프롬프트에서
          // "상대 말투에 맞춘다" 가 이를 덮어쓴다.
          // 이모지는 상대가 썼을 때만 쓴다 — 대화에서는 빈도가 아니라 상대를 따라가는 게 맞다.
          system: systemPrompt('chat', /\p{Extended_Pictographic}/u.test(reply), 'reply'),
          toolName: 'write_reply',
          toolDescription: '받은 답글에 달 답글 본문을 반환한다.',
          maxTokens: 2000,
        },
      ),
    )
    return { ok: true, text: fitText(res.text).text, mocked: false }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 남의 게시물에 남길 첫 댓글을 생성한다 (keyword-scout 경로).
 *
 * 답글 생성과 프롬프트를 나눈 이유: 이건 **처음 보는 사람의 글**이다. 내 글에 달린 답글과
 * 달리 맥락이 없고, 잘못 쓰면 홍보 계정으로 보인다. 그래서 "내 경험 한 줄 + 되질문" 으로
 * 더 조심스럽게 제한한다.
 */
export async function generateOutboundComment(
  postText: string,
  authorUsername: string | null,
): Promise<{ ok: true; text: string; mocked: boolean } | { ok: false; error: string }> {
  const body = postText.trim()
  if (!body) return { ok: false, error: '원문이 비어 있어 댓글을 쓸 수 없습니다.' }

  if (!isClaudeConfigured()) {
    return { ok: true, text: '[목업] 내 경험 한 줄과 되질문이 들어갈 자리입니다.', mocked: true }
  }

  const Schema = z.object({ text: z.string().min(1) })
  try {
    const res = await withRetry(() =>
      generateStructured(
        [
          `## ${authorUsername ? `@${authorUsername}` : '어떤 사람'} 의 게시물`,
          body.slice(0, 800),
          '',
          '## 할 일',
          '이 글에 남길 댓글을 쓴다. **처음 말을 거는 사람**이라는 걸 잊지 마라.',
          '- 100자 이내. 두 문장 이하.',
          '- 내 경험을 한 줄로 겹쳐 놓고, 그 사람 상황을 묻는 질문 하나로 닫는다.',
          '- 칭찬만 하는 댓글, "좋은 글 감사합니다" 류의 빈 댓글은 쓰지 않는다.',
          '- 내 계정·글·제품을 언급하거나 링크를 넣지 않는다. 홍보로 읽히면 실패다.',
          '- 조언·훈계·평가하지 않는다.',
          '- **말투는 원문에 맞춘다.** 원문이 반말이면 반말(해체: -어/-네/-더라)로, ' +
            '존댓말이면 존댓말로 쓴다. 처음 말을 거는 자리라 애매하면 존댓말이 안전하다.',
          '- 해라체("-다" 종결)는 쓰지 않는다.',
          '- 글의 결이 광고·판매·정치·논쟁이면 댓글을 쓸 가치가 없다. ' +
            'text 를 정확히 "SKIP" 한 단어로만 반환해라.',
        ].join('\n'),
        {
          type: 'object',
          properties: {
            text: { type: 'string', description: '댓글 본문 100자 이내. 부적절하면 "SKIP".' },
          },
          required: ['text'],
        },
        Schema,
        {
          // 처음 말을 거는 자리라 이모지도 상대가 먼저 쓴 경우에만 쓴다
          system: systemPrompt('chat', /\p{Extended_Pictographic}/u.test(body), 'reply'),
          toolName: 'write_comment',
          toolDescription: '남의 게시물에 남길 댓글 본문을 반환한다.',
          maxTokens: 2000,
        },
      ),
    )
    const text = res.text.trim()
    if (text === 'SKIP' || text.toUpperCase() === 'SKIP') {
      return { ok: false, error: '댓글을 달 가치가 없는 글로 판단했습니다.' }
    }
    return { ok: true, text: fitText(text).text, mocked: false }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/* ── topic_tag 제안 ─────────────────────────────────────── */

/**
 * 본문에 맞는 topic_tag 를 제안한다 (수동 작성 화면의 "태그 제안" 버튼).
 * 값싼 판단이라 fast 모델 + thinking off 로 돌린다.
 */
export async function suggestTopicTag(
  text: string,
): Promise<{ ok: true; tag: string | null } | { ok: false; error: string }> {
  const body = text.trim()
  if (!body) return { ok: false, error: '본문을 먼저 입력하세요.' }
  if (!isClaudeConfigured()) return { ok: false, error: 'Claude 키가 설정되지 않았습니다.' }

  const Schema = z.object({ topic_tag: z.string() })
  try {
    const res = await withRetry(
      () =>
        generateStructured(
          [
            '아래 Threads 게시물에 붙일 주제 태그를 하나 정해라.',
            '- 한국어 낱말 하나 (예: 아침루틴, 홈트, 식단기록)',
            '- 마침표(.)와 앰퍼샌드(&) 불가, 50자 이하, # 없이',
            '- 너무 일반적인 말(일상, 생각)보다 글의 실제 소재를 담아라.',
            '',
            '## 본문',
            body.slice(0, 1000),
          ].join('\n'),
          {
            type: 'object',
            properties: { topic_tag: { type: 'string', description: '주제 태그 한 낱말' } },
            required: ['topic_tag'],
          },
          Schema,
          { toolName: 'suggest_tag', tier: 'fast', think: false, maxTokens: 512 },
        ),
      2,
    )
    return { ok: true, tag: sanitizeTopicTag(res.topic_tag) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
