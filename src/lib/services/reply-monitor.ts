/**
 * 받은 답글 수집 → 스팸 표시 → (사람이 요청하면) 답글 초안 생성.
 *
 * 이 기능이 왜 성장의 핵심인가
 *   앱 심사 전에는 "모르는 사람 글에 댓글" 이 API 로 불가능하다 (내가 root 소유자인 글에만
 *   답글을 달 수 있다). 그래서 지금 쓸 수 있는 유일한 대화 채널이 **내 글에 달린 답글** 이고,
 *   여기서 대화가 이어지느냐가 노출·팔로워로 직결된다.
 *
 * 설계 결정 세 가지
 * 1. **자동 숨김을 하지 않는다.** 스팸 판정은 오탐이 난다. 오탐으로 진짜 사람의 답글을
 *    숨기면 소통 기회를 영구히 잃는다. `is_spam`/`spam_score`/근거만 저장하고 숨기기는
 *    사람이 버튼으로 누른다.
 * 2. **루트 게시물에만 conversation 을 호출한다.** 문서가 "is only intended to be used on
 *    the root-level threads with replies" 라고 못 박고 있다.
 * 3. **기본은 자동 게시하지 않는다.** 답글은 남에게 직접 말을 거는 행위라 잘못 나가면 되돌릴 수 없다.
 *    설정 → 댓글 자동화에서 '초안 자동 생성' 을 켜면 수집 뒤 초안을 만들고(승인 큐로),
 *    '답글 자동 게시' 까지 켜면 검토 경고 없는 초안만 승인 상태로 만든다. 게시 잡이 게시 시간대를 확인한
 *    뒤 대기열에 넣고, 대기열이 답글 사이 간격을 지킨다. 글의 자동 게시 모드(auto_publish)와는 따로다.
 */
import { z } from 'zod'
import { trackMenuWork } from './menu-work'
import { createHash } from 'node:crypto'
import { logInfo, logWarn } from '@/lib/activity-log'
import { isSharari } from '@/lib/comment-tags'
import { apiPause } from '@/lib/api-block'
import { cancelReplyDrafts, cancellationNote, conversationBlockReason, hasObservedOwnedAnswer } from '@/lib/services/reply-safety'
import { generateStructured, isClaudeConfigured, withRetry } from '@/lib/clients/claude'
import {
  ThreadsApiError,
  getConversation,
  listOwnThreads,
  manageReply,
  type HideStatus,
  type ConversationCredential,
} from '@/lib/clients/threads'
import { getDb } from '@/lib/db'
import { createDraft, updateDraft } from '@/lib/services/composer'
import { generateReplyText, type DeclinedReply } from '@/lib/services/content-generator'
import { getPost, type PostRow } from '@/lib/services/queue'
import { SQL_NOW, sqlTime } from '@/lib/time'
import { mutationBlocked } from '@/lib/services/post-safety'
import { getPersona, personaSince } from '@/lib/services/persona'
import { sanitizeText } from '@/lib/redact'
import { captureReplyCredential, replyCredentialFingerprint, getReplySync, replySyncBlockReason, MAX_REPLY_SYNC_PAGES, type ReplySyncRow } from '@/lib/services/reply-sync'
import { answerable, replyLevel } from '@/lib/services/reply-level'
import { commentMediaLabel, hasCommentMedia, isBlankComment } from '@/lib/comment-media'
import { replyLookbackDays, AUTO_DRAFT_SAFETY_CAP } from '@/lib/reply-settings'

export type IncomingReplyRow = {
  id: number
  threads_reply_id: string
  root_post_id: number | null
  parent_reply_id: string | null
  author_username: string | null
  text: string | null
  permalink: string | null
  timestamp: string | null
  hide_status: HideStatus | null
  is_reply_owned_by_me: number
  is_spam: number
  spam_score: number | null
  spam_reason: string | null
  hidden_at: string | null
  replied_post_id: number | null
  status: 'new' | 'drafted' | 'responded' | 'ignored'
  fetched_at: string
  liked_at: string | null
  caution_reason: string | null
  /** 사람이 주의를 해제한 시각 — 주의 규칙·판정이 다시 표시하지 않는다 */
  caution_cleared_at: string | null
  seen_scan: number | null
  /** 끝까지 읽은 수집에서 보이지 않은 시각 — Threads 에서 지워졌다 */
  gone_at: string | null
  declined_at: string | null
  decline_reason: string | null
  /** 사람이 아니라 앱(AI 판단·댓글 수정)이 답하지 않기로 한 이유. 있으면 'AI 생략' 칸에 든다 */
  skip_reason: string | null
  media_type: string | null
  media_url: string | null
  draft_requested_at: string | null
  draft_started_at: string | null
  draft_finished_at: string | null
  draft_outcome: 'made' | 'skipped' | 'flagged' | 'failed' | null
  draft_error: string | null
  draft_batch: number | null
}

/** 답글을 훑을 기간 (설정 화면에서 바꾼다). 오래된 글의 대화는 이미 식었고 API 호출만 늘어난다. */
const lookbackDays = () => replyLookbackDays()
// Threads 는 timestamp 를 '+0000' 으로 준다. SQLite julianday 는 이 형식을 읽지 못해 NULL 이 된다 —
// 그대로 비교하면 모든 댓글이 '오래된 댓글' 로 빠져 스팸 판정도 초안도 만들어지지 않는다.
const recentReplySql = () => `COALESCE(${sqlTime('timestamp')}, julianday(fetched_at)) >= julianday('now','-${lookbackDays()} days')`

/* ── 조회 ─────────────────────────────────────────────────── */

export function getReply(id: number): IncomingReplyRow | undefined {
  return getDb().prepare('SELECT * FROM incoming_replies WHERE id = ?').get(id) as
    | IncomingReplyRow
    | undefined
}

/** 답글 화면 목록. 내가 쓴 답글은 제외한다 (대응 대상이 아니다). */
export function listIncomingReplies(limit = 100): IncomingReplyRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM incoming_replies
        WHERE is_reply_owned_by_me = 0 AND gone_at IS NULL
        ORDER BY COALESCE(timestamp, fetched_at) DESC
        LIMIT ?`,
    )
    .all(limit) as IncomingReplyRow[]
}

/**
 * 화면용 목록. 답글만 보여 주면 "무슨 글에 달린 답인지" 를 알 수 없어 사람이 판단할 수 없다.
 * 원글 본문과 우리가 만든 초안을 한 쿼리로 같이 가져온다 (행마다 다시 조회하지 않게).
 */
export type ReplyView = IncomingReplyRow & {
  root_text: string | null
  root_permalink: string | null
  draft_text: string | null
  draft_status: string | null
  draft_revision: number | null
}

export function listRepliesForView(limit = 100, replyId?: number): ReplyView[] {
  return getDb()
    .prepare(
      `SELECT r.*,
              root.text      AS root_text,
              root.permalink AS root_permalink,
              draft.text     AS draft_text,
              draft.status   AS draft_status,
              draft.content_revision AS draft_revision
         FROM incoming_replies r
         LEFT JOIN posts root  ON root.id  = r.root_post_id
         LEFT JOIN posts draft ON draft.id = r.replied_post_id
        WHERE r.is_reply_owned_by_me = 0 AND r.gone_at IS NULL
          AND (? IS NULL OR r.id=?)
        ORDER BY COALESCE(r.timestamp, r.fetched_at) DESC
        LIMIT ?`,
    )
    .all(replyId ?? null, replyId ?? null, limit) as ReplyView[]
}

export function countRepliesByStatus(): Record<IncomingReplyRow['status'], number> {
  const rows = getDb()
    .prepare(
      `SELECT status, COUNT(*) AS c FROM incoming_replies
        WHERE is_reply_owned_by_me = 0 AND gone_at IS NULL GROUP BY status`,
    )
    .all() as { status: IncomingReplyRow['status']; c: number }[]
  const out = { new: 0, drafted: 0, responded: 0, ignored: 0 }
  for (const r of rows) out[r.status] = r.c
  return out
}

/* ── 스팸 판별 ────────────────────────────────────────────── */

const SpamVerdict = z.object({
  is_spam: z.boolean(),
  score: z.number().min(0).max(1),
  reason: z.string(),
  caution: z.boolean().optional(),
  caution_reason: z.string().optional(),
})

export type SpamResult = { is_spam: boolean; score: number | null; reason: string; caution: string | null }

/**
 * 만남 제안·연락처(메신저 ID)·신상 질문·정체 의심. 답글을 달지 않고 표시만 한다.
 * 정체 의심("남의 사진 같은데", "AI 아냐?") 에 해명 답글을 달면 대화가 커질 뿐이라 같은 취급을 한다.
 *
 * 스팸 규칙과 달리 **짧은 글에도 먼저 적용한다** — "카톡 아이디?" 는 8자 안에 들어간다.
 * 여기서는 오해의 여지가 적은 표현만 잡고, 돌려 말한 것은 모델 판정에 맡긴다.
 */
const CAUTION_RULES: [RegExp, string][] = [
  [/(만나(요|자|실래|볼래|고\s*싶|서\s*(얘기|커피|밥))|만날\s*(래|수)|한\s*번\s*(봬|뵈|봐)요|직접\s*(뵙|봬|만)|커피\s*한\s*잔\s*(해|할|하실)|밥\s*(한\s*번|같이)\s*(먹|해|하실)|술\s*한\s*잔|번개\s*(해|할|하실|ㄱ))/, '만남 제안'],
  [/(카톡|카카오톡|오픈\s*채팅|오픈톡|텔레그램|텔레\s*아이디|라인\s*아이디|인스타\s*(아이디|계정|주소)|아이디\s*(가\s*)?(뭐|알려|좀|주|줘)|연락처|전화\s*번호|번호\s*(좀|뭐|알려|주|줘|교환)|010[-\s.]?\d{3,4}|쪽지\s*(보내|주|줘|드|할)|메[시세]지\s*(보내|주|줘|드|할))/i, '연락처·메신저 요청'],
  // 사진·정체 의심 — '같다' 는 '같아·같은데·같네' 만 잡는다 ('AI 같은 거 배우는 중', '로봇 같은 하루' 는 일상 대화)
  [/(남(의)?\s*사진(\s*(같|아니|아냐|이지|인\s*듯|인데|쓰|퍼|도용|가져|훔)|\s*$|[.?!…])|(퍼온|퍼\s*온|훔친|주운|가져온)\s*사진|사진\s*(퍼\s*온|퍼왔|훔|도용|주워)|(사진|계정|얼굴)\s*도용|사칭|(가짜|페이크|fake)\s*(계정|사진|인물|같(아|은데|네|다)|아니(지|야|죠|에요)|아냐|이지|임)|가계정|주작|합성\s*(사진|같(아|은데|네|다)|티)|(?<![가-힣a-z])(ai|에이아이)\s*(사진|같(아|은데|네|다)|아니(지|야|죠|에요)|아냐|이지|이죠|임|로\s*만든|생성)|(?<![가-힣a-z])(봇|bot)\s*(같(아|은데|네|다)|아니(지|야|죠|에요)|아냐|이지|인가|이야|임)|본인\s*(맞(아|나|냐|으세요|음|죠)|인증|사진\s*(맞|아니|인가))|인증\s*해\s*(봐|줘|주세요|보세요)|인증\s*부탁|실존\s*인물|컨셉\s*계정|업자\s*(같(아|은데|네|다)|계정|아니(지|야|죠|에요)|아냐)|사기\s*(꾼|계정)|승무원\s*(맞(아|나|냐|으세요|음|죠|긴)|인\s*척|코스프레))/i, '사진·정체 의심'],
  // AI 라는 말만 던지거나 AI 티를 말하는 댓글 (2026-11-18 사용자: "ai..." 는 누가 봐도 AI 의심이다. 사진 글이면 더더욱).
  // 상대가 자기 얘기를 하는 "AI로 음악 만든다" 는 잡지 않는다 — 'ai로' 뒤에 바로 만들다가 올 때만 본다
  [/(^\s*(ai|에이아이|인공지능)\s*[.…?!~ㅋㅎㅠㅜ;,\s]*$|^\s*(ai|에이아이)\s*[.…]{2,}|(?<![가-힣a-z])(ai|에이아이|인공지능)\s*(티|느낌|꽃|그림|얼굴|인물|이미지|필터|돌린|극혐|쓴|썼|인\s*(뎅|듯|가|거|데|줄)|냐|야\s*[?？]|맞(지|죠|네|는|아)|로\s*(다\s*)?(만(든|들|드)|돌|생성))|가짜\s*같(음|아요|네요|은)|(?<![가-힣a-z])(ai|에이아이)\s*$)/i, '사진·정체 의심'],
  // 계정·AI 의심 (2026-12-13 대개편 사용자: 아이디·사진·페르소나를 바꿨다 — "의심하는 사람이 있으면 무시하고 주의로 넣어 둬, 내가 차단한다").
  // 계정 주인이 바뀌었다, 봇·GPT·매크로가 단다, 광고·쿠팡 업자 계정이다 같은 말. 쿠팡 링크를 묻는 말은 잡지 않는다
  [/((계정|아이디|계정\s*주인|운영자|글쓴이)\s*(이|가|은|는)?\s*(바뀌|바뀐|바뀜|바꼈|바꾼|바꿨|바꾸셨|바꾸신|달라졌)|주인\s*(이|가|은|는)?\s*(바뀌|바뀐|바뀜|바꼈)|계정\s*(을|를)?\s*(팔|샀|산\s*거|사고\s*팔|매입|구매)|(전엔|전에는|원래|예전엔|예전에는)\s*(승무원|여자|여성|언니|누나)|승무원\s*(계정|이던|이었던|분\s*어디)|(?<![가-힣a-z])(봇|bot)\s*(이다|이네|네|임|이였|였|인\s*듯|인가|이냐|이지|돌리|계정)|(?<![가-힣a-z])(ai|에이아이)\s*(네|다|가\s*(쓴|다는|단|답|썼)|답글|댓글)|(?<![가-힣a-z])(gpt|지피티|챗\s*gpt|챗지피티|클로드|제미나이)|자동\s*(답글|댓글|응답)|매크로|광고\s*계정|홍보\s*계정|쿠팡\s*(계정|업자|알바|봇|파트너스\s*계정))/i, '계정·AI 의심'],
  // 성인·도박·유흥·불법은 홍보여도 주의 (2026-11-12 사용자). '오피스텔'·'대마도'·'~일수록' 같은 일상어에 걸리지 않게 좁게 잡는다
  [/(토토\s*사이트|카지노|바카라|홀덤\s*(펍|사이트)|먹튀|도박|베팅|배팅|조건\s*만남|풀싸롱|룸살롱|노래방\s*도우미|유흥\s*(업소|알바|주점)|성인\s*(방송|사이트|용품|채팅|인증)|19금|야동|마약|대포\s*(통장|폰)|불법\s*(대출|촬영|도박)|급전|카드\s*깡)/i, '성인·도박·유흥·불법'],
  [/(실명|본명|이름\s*(이|은)?\s*(뭐|알려)|어디\s*(살|사세|사시|사는|사냐)|사는\s*곳|집\s*(이|은)?\s*어디|(동네|사는\s*동)\s*(가|는|이)?\s*어디|(무슨|어느|어디)\s*항공(사)?|항공사\s*(가|는|이)?\s*(어디|뭐|알려|어느)|회사\s*(가|는|이)?\s*(어디|알려)|얼굴\s*(공개|보여|사진)|셀카\s*(좀|올려|보여|보내))/, '개인 신상 질문'],
]

/** DM 요청. 장사하며 '디엠 줘' 하는 건 홍보라 주의가 아니다 (2026-11-12 사용자: 브랜드 홍보는 허용) */
const DM_REQUEST = /(\bdm\b|디엠)/i
const BUSINESS = /(판매|파는|팔(아|고|때|면|아요|어요)|사면|구매|주문|문의|가게|매장|운영|상품|제품|환불|가격|할인|배송|택배)/

export function cautionRule(text: string): string | null {
  for (const [re, reason] of CAUTION_RULES) if (re.test(text)) return reason
  if (DM_REQUEST.test(text) && !BUSINESS.test(text)) return '연락처·메신저 요청'
  return null
}

/**
 * 규칙 기반 1차 판별.
 *
 * 왜 AI 앞에 규칙을 두는가: 답글 수집은 1시간마다 돌고 답글은 수십 개씩 들어온다.
 * 명백한 광고(링크 + 홍보 문구)를 매번 모델에 물으면 비용과 지연만 늘어난다.
 * 여기서 확신할 수 있는 것만 잡고, 애매한 것은 모델에게 넘긴다.
 *
 * @returns 확신하면 판정, 애매하면 null
 */
function ruleBasedSpam(text: string): { is_spam: boolean; score: number; reason: string } | null {
  const t = text.trim()
  if (t.length === 0) return { is_spam: false, score: 0, reason: '본문이 비어 있습니다.' }

  const hasLink = /(https?:\/\/|bit\.ly|t\.me|open\.kakao|카톡|톡방|dm\s*주세요|디엠)/i.test(t)
  const salesWords =
    /(무료체험|공동구매|최저가|환급|수익|부업|재택|투잡|이벤트\s*당첨|후상|초대\s*코드|가입\s*시)/
  const guaranteeWords = /(100%|보장|확실히\s*빠|즉시\s*효과)/

  // 링크 + 판매 문구가 함께 있으면 사람이 봐도 스팸이다
  if (hasLink && salesWords.test(t)) {
    return { is_spam: true, score: 0.95, reason: '링크와 판매·홍보 문구가 함께 있습니다.' }
  }
  if (salesWords.test(t) && guaranteeWords.test(t)) {
    return { is_spam: true, score: 0.9, reason: '효과 보장과 판매 문구가 함께 있습니다.' }
  }
  // 아주 짧은 인사·이모지는 스팸이 아니다 (답할 가치는 별개 문제다)
  if (t.length <= 8 && !hasLink) {
    return { is_spam: false, score: 0.05, reason: '짧은 인사·반응입니다.' }
  }
  return null
}

/**
 * 답글 하나의 스팸 여부를 판정한다. 규칙으로 확신하지 못하면 모델에게 묻는다.
 * 판정 실패는 미확인(NULL)으로 남겨 자동 응답에 사용하지 않는다.
 */
export async function scoreSpam(text: string): Promise<SpamResult> {
  const caution = cautionRule(text)
  const quick = ruleBasedSpam(text)
  if (quick) return { ...quick, caution }
  if (!isClaudeConfigured()) {
    return { is_spam: false, score: null, reason: 'Claude 키가 없어 판정을 보류합니다.', caution }
  }

  try {
    const res = await withRetry(
      () =>
        generateStructured(
          [
            '아래는 내 Threads 게시물에 달린 답글이다. 스팸/광고인지 판정해라.',
            '',
            '스팸으로 볼 것: 투자·코인 리딩방, 부업·재택 수익 권유, 게시물과 상관없는 링크를 도배하는 기계적인 광고,',
            '같은 문구를 복사해 붙인 티가 나는 광고.',
            '',
            '스팸이 **아닌** 것: 짧은 공감이나 이모지, 질문, 반대 의견, 무성의해 보이는 칭찬,',
            '오타가 많은 글, 광고처럼 들리지만 자기 경험을 말하는 글.',
            '스하리·반하리·맞팔·선팔 같은 품앗이 문구 (이 계정도 참여하는 문화다 — 하트·리포스트·답글을 주고받자는 인사).',
            '자기 가게·앱·제품·계정을 소개하는 브랜드 홍보, 홍보하며 "디엠 줘·놀러 와" 하는 말.',
            '판단이 애매하면 스팸이 아닌 쪽으로 둔다 — 사람의 답글을 잘못 숨기는 것이 더 큰 손해다.',
            '',
            '스팸과 별개로 caution 도 판정해라. caution 은 답글도 공감 표시도 하지 않을 댓글이다:',
            '만나자는 제안, 연락처·메신저 아이디·DM 요청, 실명·사는 곳·다니던 회사(항공사)·얼굴 사진 같은',
            '개인 신상을 묻는 말, 내가 남의 사진을 쓰거나 가짜·AI·봇·업자 계정이라고 의심하거나 본인 인증을 요구하는 말,',
            '성인·도박·유흥·불법(마약·불법 대출·대포통장 등)과 관련된 말 — 홍보여도 caution 이다.',
            '"ai...", "AI티", "ai 꽃" 처럼 AI 라는 말만 던지거나 AI 같다고 하는 말도 정체 의심이라 caution 이다. 특히 사진을 올린 글에 달리면 그렇다. 상대가 자기 일(AI로 음악 만든다 등)을 말하는 것은 아니다.',
            // 2026-12-13 대개편: 아이디·페르소나를 바꿨다 — 계정이 바뀌었다·팔렸다, 답글을 봇·GPT 가 단다, 광고·쿠팡 업자 계정이라는 말도 caution
            '계정 주인이 바뀌었다·팔렸다·예전엔 다른 사람(승무원·여자)이었다는 말, 답글을 봇·GPT·AI·매크로가 단다는 말, 광고·쿠팡 업자 계정이라고 비꼬는 말도 caution 이다. 쿠팡 링크나 상품을 묻는 말은 아니다.',
            'DM 요청은 나와 따로 개인적으로 연락하자는 것만 caution 이다. 자기 상품을 사려면 디엠 달라는 홍보는 아니다.',
            '돌려 말해도 포함한다 (예: "근처면 커피 한잔?", "따로 얘기하고 싶어요", "사진이 너무 완벽한데…").',
            '일상 대화 속 가벼운 질문(어디 카페예요? 몇 시에 일어나요?)은 caution 이 아니다.',
            '',
            '## 답글',
            text.slice(0, 800),
          ].join('\n'),
          {
            type: 'object',
            properties: {
              is_spam: { type: 'boolean', description: '스팸/광고면 true' },
              score: { type: 'number', description: '스팸 확신도 0~1' },
              reason: { type: 'string', description: '판단 근거 한 문장 (한국어)' },
              caution: { type: 'boolean', description: '만남·연락처·신상 질문·정체 의심이면 true' },
              caution_reason: { type: 'string', description: 'caution 이면 무엇을 요구하는지 짧게 (한국어), 아니면 빈 문자열' },
            },
            required: ['is_spam', 'score', 'reason', 'caution', 'caution_reason'],
          },
          SpamVerdict,
          { toolName: 'judge_spam', maxTokens: 2048 },
        ),
      2,
    )
    const judged = res.caution ? (res.caution_reason?.trim() || '만남·연락처·신상 질문') : null
    return { is_spam: res.is_spam, score: res.score, reason: res.reason, caution: caution ?? judged }
  } catch (e) {
    logWarn('replies', '스팸 판정 실패 — 자동 응답을 보류합니다', { error: e })
    return { is_spam: false, score: null, reason: '판정에 실패해 보류했습니다.', caution }
  }
}

/**
 * 판정 결과를 저장한다. 쓰기 트랜잭션 안에서 부른다. 판정하는 동안 본문이 바뀌었거나 이미 판정됐으면
 * 건드리지 않는다. 주의 댓글은 대응하지 않는다 — 무시로 두고 사유를 남긴다 (화면에서 '주의 해제' 로 되돌린다).
 */
function recordSpamVerdict(row: { id: number; text: string; threads_reply_id: string }, verdict: SpamResult): boolean {
  const changed = getDb().prepare(
    `UPDATE incoming_replies SET is_spam=?, spam_score=?, spam_reason=?,
       caution_reason=CASE WHEN caution_cleared_at IS NULL THEN @caution END,
       status=CASE WHEN @caution IS NOT NULL AND caution_cleared_at IS NULL THEN 'ignored' ELSE status END
     WHERE id=? AND status='new' AND spam_score IS NULL AND text=?`,
  ).run({ caution: verdict.caution }, verdict.is_spam ? 1 : 0, verdict.score, verdict.reason, row.id, row.text)
  if (changed.changes && verdict.is_spam) cancelReplyDrafts(row.threads_reply_id, '스팸 댓글의 예약 답글을 취소했습니다.')
  else if (changed.changes && verdict.caution) cancelReplyDrafts(row.threads_reply_id, '주의 댓글(만남·연락처·신상 질문·정체 의심)의 예약 답글을 취소했습니다.')
  return changed.changes > 0
}

/**
 * 아직 응답하지 않은 댓글에 주의 규칙을 다시 적용한다. 규칙은 판정할 때 한 번만 보므로, 규칙을 늘리면
 * 이미 판정한 댓글은 빠져나간다. 모델 호출 없이 정규식만 돌리므로 수집할 때마다 돌린다.
 * @returns 새로 주의로 표시한 댓글 수
 */
export function applyCautionRules(): number {
  const db = getDb()
  const rows = db.prepare(`SELECT id, text, threads_reply_id FROM incoming_replies
    WHERE status IN ('new','drafted','ignored') AND caution_reason IS NULL AND caution_cleared_at IS NULL
      AND is_reply_owned_by_me=0 AND gone_at IS NULL AND trim(COALESCE(text,''))<>''`)
    .all() as { id: number; text: string; threads_reply_id: string }[]
  // 응답하지 않기로 한 댓글(AI 생략 포함)도 주의에 해당하면 주의로 옮긴다 (2026-11-18 사용자: 'ai...' 가 AI 생략에 들어가 있었다).
  // 사람이 주의를 해제한 댓글(caution_cleared_at)은 건드리지 않는다
  const mark = db.prepare(`UPDATE incoming_replies SET caution_reason=?, status='ignored'
    WHERE id=? AND caution_reason IS NULL AND caution_cleared_at IS NULL AND status IN ('new','drafted','ignored') AND text=?`)
  let marked = 0
  for (const row of rows) {
    const reason = cautionRule(row.text)
    if (!reason) continue
    db.transaction(() => {
      if (!mark.run(reason, row.id, row.text).changes) return
      cancelReplyDrafts(row.threads_reply_id, `주의 댓글(${reason})의 예약 답글을 취소했습니다.`)
      marked++
    }).immediate()
  }
  if (marked) logInfo('replies', `주의 규칙으로 댓글 ${marked}개를 표시했습니다`)
  return marked
}

/* ── 수집 ─────────────────────────────────────────────────── */

export type FetchResult = {
  /** conversation 을 호출한 게시물 수 */
  postsChecked: number
  /** 새로 저장한 답글 수 (내 답글 제외) */
  added: number
  /** 이미 있어서 건너뛴 수 */
  duplicates: number
  spam: number
  errors: string[]
  /** Successfully committed pages, not failed or discarded GET attempts. */
  pagesFetched: number
  completedRoots: number
  /** Eligible at admission, but not completed by this invocation (including blocked/deferred). */
  remainingRoots: number
  /** 끝까지 읽었는데 보이지 않아 지워진 것으로 표시한 댓글 수 */
  gone: number
}

const eligibleRootSql = () => `p.status='published' AND p.type='post' AND p.publication_uncertain=0
  AND p.threads_media_id IS NOT NULL AND p.threads_media_id<>'' AND p.threads_removed_at IS NULL
  AND (julianday(p.published_at)>=julianday('now','-${lookbackDays()} days') OR s.status IN ('pending','blocked'))`

/** 중단된 수집은 하루 뒤 처음부터 다시 시도한다. 사람이 초기화하지 않아도 풀리게. */
const BLOCKED_RETRY_DUE_SQL = `julianday(COALESCE(s.last_checked_at,'1970-01-01'))<=julianday('now','-1 day')`

/** 원글 자체가 없다는 응답. 권한 문제와 구분하려고 목록 조회로 한 번 더 확인한다. */
function isMissingRoot(e: unknown): boolean {
  return e instanceof ThreadsApiError && e.requestSent !== false &&
    (e.status === 404 || e.status === 410 || (e.code === 100 && e.subcode === 33))
}

const sameText = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim()
const parseThreadsTime = (value: string | null) => (value ? Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN)

type MissingRootOutcome = { kind: 'relinked'; mediaId: string } | { kind: 'removed' }

/**
 * 원글이 Threads 에서 사라졌을 때. 같은 본문으로 다시 올린 글이 하나 있으면 그 글로 옮기고,
 * 목록 끝까지 봐도 없으면 지워진 글로 표시한다. 판단할 수 없으면 null.
 */
async function resolveMissingRoot(post: PostRow, credential: ConversationCredential): Promise<MissingRootOutcome | null> {
  const publishedAt = Date.parse(post.published_at ?? '')
  const text = sameText(post.text)
  if (!Number.isFinite(publishedAt) || !text) return null
  const { items, complete } = await listOwnThreads(new Date(publishedAt - 60_000).toISOString(), credential)
  if (items.some((item) => item.id === post.threads_media_id)) return null
  const db = getDb()
  const linked = db.prepare('SELECT 1 FROM posts WHERE threads_media_id=?')
  const reposts = items.filter((item) => sameText(item.text) === text &&
    parseThreadsTime(item.timestamp) >= publishedAt - 60_000 && !linked.get(item.id))
  if (reposts.length > 1 || (reposts.length === 0 && !complete)) return null
  return db.transaction((): MissingRootOutcome | null => {
    if (!replyScopeCurrent(post, credential)) return null
    if (reposts.length === 1) {
      const [repost] = reposts
      db.prepare(`UPDATE posts SET threads_media_id=?, permalink=COALESCE(?,permalink), updated_at=${SQL_NOW}
        WHERE id=? AND threads_media_id=?`).run(repost.id, repost.permalink, post.id, post.threads_media_id)
      return { kind: 'relinked', mediaId: repost.id }
    }
    db.prepare(`UPDATE posts SET threads_removed_at=${SQL_NOW}, updated_at=${SQL_NOW} WHERE id=? AND threads_media_id=?`)
      .run(post.id, post.threads_media_id)
    db.prepare('DELETE FROM reply_sync_state WHERE post_id=?').run(post.id)
    const open = db.prepare('SELECT threads_reply_id FROM incoming_replies WHERE root_post_id=? AND gone_at IS NULL')
      .all(post.id) as { threads_reply_id: string }[]
    for (const reply of open) {
      db.prepare(`UPDATE incoming_replies SET gone_at=${SQL_NOW} WHERE threads_reply_id=?`).run(reply.threads_reply_id)
      cancelReplyDrafts(reply.threads_reply_id, 'Threads에서 원글이 지워져 예약 답글을 취소했습니다.')
    }
    return { kind: 'removed' }
  }).immediate()
}

function replyScopeCurrent(post: PostRow, credential: ConversationCredential): boolean {
  const current = getPost(post.id)
  return replyCredentialFingerprint(captureReplyCredential()) === replyCredentialFingerprint(credential) &&
    !!current && current.status === 'published' && current.type === 'post' && current.publication_uncertain === 0 &&
    current.threads_media_id === post.threads_media_id && current.published_at === post.published_at &&
    current.content_revision === post.content_revision && current.text === post.text
}

class ReplySyncBlockedError extends Error {}

const validCursor = (value: unknown): value is string => typeof value === 'string' &&
  value.length > 0 && value.length <= 2048 && !/[\s\x00-\x1f\x7f]/.test(value) && !/^https?:/i.test(value)
const cursorHash = (cursor: string) => createHash('sha256').update(cursor).digest('hex')

function checkpointCursors(state: ReplySyncRow): string[] {
  let seen: unknown
  try { seen = JSON.parse(state.seen_cursors) } catch { throw new ReplySyncBlockedError('저장된 댓글 수집 위치가 올바르지 않습니다. 수집 위치를 초기화하세요.') }
  if (!Array.isArray(seen) || seen.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) ||
      new Set(seen).size !== seen.length || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Number.isSafeInteger(state.pages_read) || state.pages_read < 0 || state.pages_read > MAX_REPLY_SYNC_PAGES ||
      (state.next_cursor !== null && !validCursor(state.next_cursor)) ||
      (state.status === 'pending' && (seen.length !== state.pages_read ||
        (state.pages_read === 0 ? state.next_cursor !== null : state.next_cursor === null || seen.at(-1) !== cursorHash(state.next_cursor)))) ||
      (state.status === 'complete' && (state.next_cursor !== null || state.pages_read < 1 || seen.length !== state.pages_read - 1))) {
    throw new ReplySyncBlockedError('저장된 댓글 수집 위치가 올바르지 않습니다. 수집 위치를 초기화하세요.')
  }
  if (state.status === 'pending' && state.pages_read >= MAX_REPLY_SYNC_PAGES) {
    throw new ReplySyncBlockedError('댓글 수집 안전 상한에 도달했습니다. 수집 기록을 확인하세요.')
  }
  return seen
}

// The client validates provider data; validate the commit boundary too (including mock mode).
const ReplyPage = z.object({
  replies: z.array(z.object({
    id: z.string().min(1), text: z.string().optional(), username: z.string().nullable().optional(),
    permalink: z.string().nullable().optional(), timestamp: z.string().optional(),
    replied_to: z.object({ id: z.string().min(1) }).optional(),
    root_post: z.object({ id: z.string().min(1) }).optional(),
    is_reply_owned_by_me: z.boolean().optional(),
    media_type: z.string().nullable().optional(), media_url: z.string().nullable().optional(),
    thumbnail_url: z.string().nullable().optional(),
    hide_status: z.enum(['NOT_HUSHED', 'UNHUSHED', 'HIDDEN', 'COVERED', 'BLOCKED', 'RESTRICTED']).optional(),
  })).max(50),
  nextCursor: z.string().refine(validCursor).nullable(),
})

/** Must run in the same transaction as ingestion and checkpoint advancement. */
function reconcileOwnedAnswers(rootId: number | null): void {
  const db = getDb()
  const answered = db.prepare(`SELECT DISTINCT target.id,target.threads_reply_id
    FROM incoming_replies child JOIN incoming_replies target
      ON target.threads_reply_id=child.parent_reply_id AND target.root_post_id=child.root_post_id
    WHERE child.is_reply_owned_by_me=1 AND target.is_reply_owned_by_me=0
      AND (? IS NULL OR target.root_post_id=?)`).all(rootId, rootId) as { id: number; threads_reply_id: string }[]
  for (const target of answered) {
    // Explicit ignores still stop descendants; only cancel drafts directly answering this target.
    db.prepare("UPDATE incoming_replies SET status='responded' WHERE id=? AND status NOT IN ('responded','ignored')").run(target.id)
    const drafts = db.prepare("SELECT id FROM posts WHERE type='reply' AND reply_to_threads_id=? AND status NOT IN ('published','rejected')")
      .all(target.threads_reply_id) as { id: number }[]
    for (const draft of drafts) cancelReplyDrafts(target.threads_reply_id, 'Threads에서 이미 답변한 댓글의 예약 답글을 취소했습니다.', draft.id)
  }
}

let inflightPromise: Promise<FetchResult> | undefined
const pendingCollections = new Map<number | 'all', Promise<FetchResult>>()

function requestCollection(postId?: number): Promise<FetchResult> {
  const key = postId ?? 'all'
  const existing = pendingCollections.get(key)
  if (existing) return existing
  // A one-post result cannot satisfy an all-post request. Queue different scopes,
  // but join identical requests so repeated clicks do not spend extra API calls.
  const work = inflightPromise
    ? inflightPromise.catch(() => undefined).then(() => collectReplies(postId))
    : collectReplies(postId)
  const current = work.finally(() => {
    pendingCollections.delete(key)
    if (inflightPromise === current) inflightPromise = undefined
  })
  pendingCollections.set(key, current)
  inflightPromise = current
  return current
}

export function fetchNewReplies(): Promise<FetchResult> {
  return requestCollection()
}

/**
 * 글 하나의 댓글만 가져온다 — 기본 수집 기간이 지난 글도 (댓글 관리의 '이 글 댓글 확인').
 * 다른 확인이 돌고 있으면 끝난 뒤에 한다. 댓글이 많아 한 번에 다 못 읽으면 다음 '지금 확인' 이 이어 읽는다.
 */
export function fetchRepliesFor(postId: number): Promise<FetchResult> {
  return requestCollection(postId)
}

/** 글 하나만 고를 때의 조건 — 게시된 내 글이면 기간과 상관없다. */
const ONE_ROOT_SQL = `p.id=@only AND p.status='published' AND p.type='post' AND p.publication_uncertain=0
  AND p.threads_media_id IS NOT NULL AND p.threads_media_id<>'' AND p.threads_removed_at IS NULL`

async function collectReplies(only?: number): Promise<FetchResult> {
  return trackMenuWork('comments', () => collectRepliesImpl(only))
}

async function collectRepliesImpl(only?: number): Promise<FetchResult> {
  const started = Date.now()
  const result: FetchResult = { postsChecked: 0, added: 0, duplicates: 0, spam: 0, errors: [], pagesFetched: 0, completedRoots: 0, remainingRoots: 0, gone: 0 }
  const db = getDb()
  const credential: ConversationCredential = captureReplyCredential()
  const fingerprint = replyCredentialFingerprint(credential)
  const { eligible, posts } = db.transaction(() => {
    const where = only === undefined ? eligibleRootSql() : ONE_ROOT_SQL
    const bind = only === undefined ? {} : { only }
    const eligible = (db.prepare(`SELECT COUNT(*) AS count FROM posts p LEFT JOIN reply_sync_state s ON s.post_id=p.id
      WHERE ${where}`).get(bind) as { count: number }).count
    const posts = db.prepare(`SELECT p.* FROM posts p LEFT JOIN reply_sync_state s ON s.post_id=p.id
      WHERE ${where}
        AND (s.status IS NULL OR s.status<>'blocked' OR s.media_id<>p.threads_media_id OR s.credential_fingerprint<>@fingerprint
          OR ${BLOCKED_RETRY_DUE_SQL})
      ORDER BY s.last_checked_at IS NOT NULL, s.last_checked_at, p.id LIMIT 30`).all({ ...bind, fingerprint }) as PostRow[]
    return { eligible, posts }
  })()
  result.remainingRoots = eligible
  const pause = apiPause('replies')
  if (pause) return { ...result, errors: [pause.message] }
  const completed = new Map<PostRow, number>()
  let attempts = 0
  let removedRoots = 0
  let stop = false

  const insert = db.prepare(
    `INSERT INTO incoming_replies
       (threads_reply_id, root_post_id, parent_reply_id, author_username, text,
        permalink, timestamp, hide_status, is_reply_owned_by_me, media_type, media_url, fetched_at)
     VALUES (@threads_reply_id, @root_post_id, @parent_reply_id, @author_username, @text,
             @permalink, @timestamp, @hide_status, @is_reply_owned_by_me, @media_type, @media_url, ${SQL_NOW})
     ON CONFLICT(threads_reply_id) DO NOTHING`,
  )
  // 사진 주소는 Threads CDN 이라 만료된다 — 볼 때마다 새 주소로 바꾼다
  const refreshMedia = db.prepare('UPDATE incoming_replies SET media_type=COALESCE(?,media_type), media_url=COALESCE(?,media_url) WHERE threads_reply_id=?')
  // 이번 회차에 보였다 — 지워진 것으로 표시했던 댓글이 다시 보이면 되살린다
  const markSeen = db.prepare('UPDATE incoming_replies SET seen_scan=?, gone_at=NULL WHERE threads_reply_id=?')
  // 숨김 상태는 threads.com 에서 사람이 직접 바꿀 수 있으므로 매번 최신값으로 덮는다
  const refresh = db.prepare(`UPDATE incoming_replies SET hide_status=@hide,
    hidden_at=CASE WHEN @hidden THEN hidden_at ELSE NULL END,
    status=CASE WHEN @hidden AND status<>'responded' THEN 'ignored' ELSE status END
    WHERE threads_reply_id=@id`)

  for (const post of posts) {
    if (stop || attempts >= 30 || Date.now() - started >= 120_000) break
    const pause = apiPause('replies')
    if (pause) { result.errors.push(pause.message); break }
    let state: ReplySyncRow | undefined
    let observedRevision: number | undefined
    let seen: string[] = []
    let checked = false
    const assertScope = () => {
      if (!replyScopeCurrent(post, credential)) throw new Error('조회 중 계정 또는 원글이 변경돼 페이지를 저장하지 않았습니다.')
      if (state) {
        const current = getReplySync(post.id)
        if (!current || current.revision !== state.revision || current.status !== 'pending' ||
            current.media_id !== post.threads_media_id || current.credential_fingerprint !== fingerprint) {
          throw new Error('다른 작업에서 수집 위치가 변경돼 페이지를 저장하지 않았습니다.')
        }
      }
    }
    try {
      // Claim even a resumed scan: another process or an actor reset fences this worker by revision.
      state = db.transaction(() => {
        assertScope()
        const previous = getReplySync(post.id)
        observedRevision = previous?.revision
        const changedScope = previous && (previous.media_id !== post.threads_media_id || previous.credential_fingerprint !== fingerprint)
        const retryBlocked = previous?.status === 'blocked' && !changedScope &&
          (db.prepare(`SELECT ${BLOCKED_RETRY_DUE_SQL} AS due FROM reply_sync_state s WHERE post_id=?`).get(post.id) as { due: number }).due === 1
        if (previous?.status === 'blocked' && !changedScope && !retryBlocked) return undefined
        const restart = !previous || changedScope || previous.status !== 'pending'
        if (previous && !changedScope && !retryBlocked) checkpointCursors(previous)
        db.prepare(`INSERT INTO reply_sync_state(post_id,media_id,credential_fingerprint,last_checked_at,revision,scan_id)
          VALUES (?,?,?,${SQL_NOW},1,1)
          ON CONFLICT(post_id) DO UPDATE SET media_id=excluded.media_id,credential_fingerprint=excluded.credential_fingerprint,
            scan_id=CASE WHEN @restart THEN scan_id+1 ELSE scan_id END,
            next_cursor=CASE WHEN @restart THEN NULL ELSE next_cursor END,
            seen_cursors=CASE WHEN @restart THEN '[]' ELSE seen_cursors END,
            pages_read=CASE WHEN @restart THEN 0 ELSE pages_read END,
            last_completed_at=CASE WHEN @restart THEN NULL ELSE last_completed_at END,
            status='pending',error=NULL,last_checked_at=${SQL_NOW},revision=revision+1`)
          .run({ restart: restart ? 1 : 0 }, post.id, post.threads_media_id, fingerprint)
        return getReplySync(post.id)!
      }).immediate()
      if (!state) continue
      seen = checkpointCursors(state)
      for (let pageIndex = 0; pageIndex < 3 && attempts < 30 && Date.now() - started < 120_000; pageIndex++) {
        const pause = apiPause('replies')
        if (pause) { result.errors.push(pause.message); stop = true; break }
        assertScope()
        attempts++
        if (!checked) { result.postsChecked++; checked = true }
        const raw = await getConversation(post.threads_media_id!, { after: state.next_cursor, limit: 50, expectedCredential: credential })
        assertScope()
        const parsed = ReplyPage.safeParse(raw)
        if (!parsed.success || parsed.data.replies.some(r => r.root_post && r.root_post.id !== post.threads_media_id)) {
          throw new ReplySyncBlockedError('댓글 페이지 응답이 올바르지 않아 수집을 중단했습니다.')
        }
        const { replies, nextCursor } = parsed.data
        if (nextCursor !== null && (seen.includes(cursorHash(nextCursor)) || state.pages_read + 1 >= MAX_REPLY_SYNC_PAGES)) {
          throw new ReplySyncBlockedError('커서 반복 또는 전체 수집 안전 상한으로 중단했습니다. 수집 기록을 확인하세요.')
        }
        const nextSeen = nextCursor === null ? seen : [...seen, cursorHash(nextCursor)]
        const committed = db.transaction(() => {
          assertScope()
          let added = 0
          let duplicates = 0
          let gone = 0
          for (const r of replies) {
            // 영상은 썸네일을 본다. 여러 장 사진은 API 가 장별 주소를 주지 않아 종류만 남긴다
            const mediaUrl = r.media_type === 'IMAGE' ? r.media_url ?? null : r.media_type === 'VIDEO' ? r.thumbnail_url ?? null : null
            const res = insert.run({
              threads_reply_id: r.id,
              root_post_id: post.id,
              parent_reply_id: r.replied_to?.id ?? null,
              author_username: r.username ?? null,
              text: r.text ?? null,
              permalink: r.permalink ?? null,
              timestamp: r.timestamp ?? null,
              hide_status: r.hide_status ?? null,
              is_reply_owned_by_me: r.is_reply_owned_by_me ? 1 : 0,
              media_type: r.media_type ?? null,
              media_url: mediaUrl,
            })

            if (res.changes === 0) {
              duplicates++
              refreshMedia.run(r.media_type ?? null, mediaUrl, r.id)
              const previous = db.prepare('SELECT text,root_post_id FROM incoming_replies WHERE threads_reply_id=?').get(r.id) as { text: string | null; root_post_id: number | null }
              if (previous.root_post_id !== post.id) throw new ReplySyncBlockedError('다른 원글에 연결된 댓글이 반환돼 수집을 중단했습니다.')
              // Missing fields must not erase an earlier owned-answer observation.
              db.prepare(`UPDATE incoming_replies SET
                is_reply_owned_by_me=MAX(is_reply_owned_by_me,?),
                parent_reply_id=COALESCE(?,parent_reply_id) WHERE threads_reply_id=?`)
                .run(r.is_reply_owned_by_me ? 1 : 0, r.replied_to?.id ?? null, r.id)
              if (typeof r.text === 'string' && previous.text !== r.text) {
                db.prepare(`UPDATE incoming_replies SET text=?, spam_score=NULL, spam_reason=NULL,
                  skip_reason=CASE WHEN status='drafted' THEN '상대가 댓글을 고쳐 초안을 취소했습니다. 내용을 다시 확인하세요.' ELSE skip_reason END,
                  status=CASE WHEN status='drafted' THEN 'ignored' ELSE status END WHERE threads_reply_id=?`).run(r.text, r.id)
                cancelReplyDrafts(r.id, '상대 댓글 내용이 바뀌어 기존 답글을 취소했습니다. 내용을 다시 확인하세요.')
              }
              if (r.hide_status) {
                const hidden = !['NOT_HUSHED', 'UNHUSHED'].includes(r.hide_status)
                refresh.run({ hide: r.hide_status, id: r.id, hidden: hidden ? 1 : 0 })
                if (hidden) cancelReplyDrafts(r.id, 'Threads에서 숨겨진 댓글의 예약 답글을 취소했습니다.')
              }
            } else if (!r.is_reply_owned_by_me) {
              added++
            }
            markSeen.run(state!.scan_id, r.id)
          }
          // 처음부터 끝까지 읽었는데 안 보인 댓글은 Threads 에서 지워졌다. 회차 기록 전에 시작한 수집(0)은 판단하지 않는다.
          if (nextCursor === null && state!.scan_id > 0) {
            const missing = db.prepare(`SELECT threads_reply_id FROM incoming_replies WHERE root_post_id=? AND gone_at IS NULL
              AND is_reply_owned_by_me=0 AND (seen_scan IS NULL OR seen_scan<>?)`).all(post.id, state!.scan_id) as { threads_reply_id: string }[]
            for (const m of missing) {
              db.prepare(`UPDATE incoming_replies SET gone_at=${SQL_NOW} WHERE threads_reply_id=?`).run(m.threads_reply_id)
              cancelReplyDrafts(m.threads_reply_id, 'Threads에서 지워진 댓글의 예약 답글을 취소했습니다.')
            }
            gone = missing.length
          }
          reconcileOwnedAnswers(post.id)
          assertScope()
          const updated = db.prepare(`UPDATE reply_sync_state SET next_cursor=?,seen_cursors=?,pages_read=pages_read+1,
            status=?,revision=revision+1,error=NULL,last_checked_at=${SQL_NOW},
            last_completed_at=CASE WHEN ? THEN ${SQL_NOW} ELSE last_completed_at END WHERE post_id=? AND revision=?`)
            .run(nextCursor, JSON.stringify(nextSeen), nextCursor === null ? 'complete' : 'pending', nextCursor === null ? 1 : 0, post.id, state!.revision)
          if (updated.changes !== 1) throw new Error('다른 작업에서 수집 위치가 변경돼 페이지를 저장하지 않았습니다.')
          return { added, duplicates, gone, state: getReplySync(post.id)! }
        }).immediate()
        result.gone += committed.gone
        result.added += committed.added
        result.duplicates += committed.duplicates
        result.pagesFetched++
        state = committed.state
        seen = nextSeen
        if (state.status === 'complete') { completed.set(post, state.revision); break }
      }
    } catch (e) {
      if (isMissingRoot(e) && attempts < 30) {
        attempts++
        const outcome = await resolveMissingRoot(post, credential).catch(() => null)
        if (outcome?.kind === 'relinked') {
          logInfo('replies', `#${post.id} 원글이 Threads에 다시 올라와 새 글로 연결했습니다`, { mediaId: outcome.mediaId })
          const relinked = getPost(post.id)
          if (relinked) posts.push(relinked)
          continue
        }
        if (outcome?.kind === 'removed') {
          logWarn('replies', `#${post.id} 원글이 Threads에서 지워져 댓글 수집 대상에서 뺐습니다`)
          removedRoots++
          continue
        }
      }
      const msg = sanitizeText(e instanceof Error ? e.message : String(e), [credential.token, state?.next_cursor ?? ''])
      result.errors.push(`#${post.id}: ${msg}`)
      // Scope/CAS loss must not even annotate another actor's checkpoint.
      db.transaction(() => {
        if (!replyScopeCurrent(post, credential)) return
        const current = getReplySync(post.id)
        if (!current || current.revision !== (state?.revision ?? observedRevision)) return
        if (!state && !(e instanceof ReplySyncBlockedError)) return
        const blocked = e instanceof ReplySyncBlockedError || (e instanceof ThreadsApiError && [400, 404, 410].includes(e.status))
        db.prepare(`UPDATE reply_sync_state SET status=?,error=?,revision=revision+1,last_checked_at=${SQL_NOW}
          WHERE post_id=? AND revision=?`).run(blocked ? 'blocked' : 'pending', msg, post.id, current.revision)
      }).immediate()
      if (replyCredentialFingerprint(captureReplyCredential()) !== fingerprint || apiPause('replies') ||
          (e instanceof ThreadsApiError && (e.isAuthError || e.isRateLimited || e.isAccessBlocked || e.isPermissionError))) stop = true
    }
  }

  applyCautionRules()

  // Legacy persisted observations can still be reconciled when there are no fetch candidates.
  if (posts.length === 0) {
    db.transaction(() => reconcileOwnedAnswers(null)).immediate()
    return result
  }

  // Retry a small unclassified backlog too, rather than treating failed classification as safe.
  // 새 댓글 전부를 판정한다 — 예전에는 확인 한 번에 5개만 판정해, 판정 안 된 댓글은 초안 대상에서 빠졌다 (2026-11-10)
  const fresh = db.prepare(`SELECT id,text,threads_reply_id,root_post_id FROM incoming_replies i WHERE status='new'
    AND is_reply_owned_by_me=0 AND is_spam=0 AND spam_score IS NULL AND hidden_at IS NULL AND gone_at IS NULL
    AND ${recentReplySql()}
    AND (hide_status IS NULL OR hide_status IN ('NOT_HUSHED','UNHUSHED')) AND trim(COALESCE(text,''))<>''
    AND EXISTS (SELECT 1 FROM posts p LEFT JOIN reply_sync_state s ON s.post_id=p.id WHERE p.id=i.root_post_id
      AND p.type='post' AND p.status='published' AND p.publication_uncertain=0 AND p.threads_media_id IS NOT NULL
      AND (s.post_id IS NULL OR (s.status='complete' AND s.media_id=p.threads_media_id AND s.credential_fingerprint=?)))
    ORDER BY id LIMIT ${AUTO_DRAFT_SAFETY_CAP}`).all(fingerprint) as { id: number; text: string; threads_reply_id: string; root_post_id: number }[]
  for (const row of fresh) {
    if (apiPause('replies')) break
    const root = posts.find(post => post.id === row.root_post_id) ?? getPost(row.root_post_id)
    const sync = getReplySync(row.root_post_id)
    const current = () => root && replyScopeCurrent(root, credential) &&
      getReplySync(root.id)?.revision === sync?.revision && !replySyncBlockReason(root.id)
    if (!current()) continue
    const verdict = await scoreSpam(row.text)
    const changed = db.transaction(() => {
      if (!current()) return false
      return recordSpamVerdict(row, verdict)
    }).immediate()
    if (changed && verdict.is_spam) result.spam++
  }

  result.completedRoots = [...completed].filter(([post, revision]) => replyScopeCurrent(post, credential) && getReplySync(post.id)?.revision === revision).length
  result.remainingRoots = eligible - removedRoots - result.completedRoots

  if (result.added || result.gone || result.errors.length) {
    logInfo('replies', `답글 수집: 신규 ${result.added}개 (스팸 의심 ${result.spam}개)${result.gone ? `, 지워진 댓글 ${result.gone}개` : ''}`, {
      posts: result.postsChecked,
      duplicates: result.duplicates,
      errors: result.errors.length ? result.errors.slice(0, 3) : undefined,
    })
  }
  return result
}

/* ── 답글 초안 ────────────────────────────────────────────── */

/**
 * 같은 대화에서 이미 주고받은 말을 모은다.
 *
 * 이게 없으면 상대가 두 번째로 답했을 때 같은 되질문을 또 하게 된다 — 대화가 제자리를
 * 돌면 사람은 떠난다. `parent_reply_id` 사슬을 거슬러 올라가며 우리 답글도 섞어 시간순으로 낸다.
 */
export function conversationHistory(reply: IncomingReplyRow): { from: 'me' | 'them'; text: string }[] {
  const db = getDb()
  const chain: { from: 'me' | 'them'; text: string; at: string }[] = []
  const seen = new Set<string>()

  let cursor = reply.parent_reply_id
  const rootId = reply.root_post_id ? getPost(reply.root_post_id)?.threads_media_id : null
  // 사슬이 길어도 최근 몇 턴이면 충분하다. 순환 참조 방어도 겸한다.
  for (let depth = 0; depth < 6 && cursor && cursor !== rootId && !seen.has(cursor); depth++) {
    seen.add(cursor)
    const prev = db
      .prepare('SELECT * FROM incoming_replies WHERE threads_reply_id = ?')
      .get(cursor) as IncomingReplyRow | undefined
    if (prev) {
      if (prev.root_post_id !== reply.root_post_id) break
      if (prev.text) {
        chain.push({
          from: prev.is_reply_owned_by_me ? 'me' : 'them',
          text: prev.text,
          at: prev.timestamp ?? prev.fetched_at,
        })
      }
      cursor = prev.parent_reply_id
      continue
    }
    // 우리가 게시한 답글은 posts 에 있다 (incoming_replies 에 안 들어올 수 있다)
    const ours = db
      .prepare("SELECT text, published_at, created_at, reply_to_threads_id FROM posts WHERE threads_media_id = ? AND status='published' AND type<>'post'")
      .get(cursor) as { text: string; published_at: string | null; created_at: string; reply_to_threads_id: string | null } | undefined
    if (!ours) break
    if (ours.text) {
      chain.push({ from: 'me', text: ours.text, at: ours.published_at ?? ours.created_at })
    }
    cursor = ours.reply_to_threads_id
  }

  return chain.reverse().map(({ from, text }) => ({ from, text }))
}

/** 자동 게시 경로에서 검토 사유가 붙은 답글을 다시 쓰는 횟수 */
export const REPLY_REWRITES = 2

export type DraftReplyResult =
  | { ok: true; postId: number; text: string; mocked: boolean; reviewReason?: string }
  | { ok: false; error: string; skipped?: boolean; postId?: number }

/** Human-authored responses still go to approval; editing never resumes a cancelled conversation. */
export function saveManualReply(replyId: number, text: string, expected: {
  draftId: number | null; revision: number | null; text: string
}): ReturnType<typeof createDraft> {
  return getDb().transaction((): ReturnType<typeof createDraft> => {
    const reply = getReply(replyId)
    if (!reply || reply.is_reply_owned_by_me || reply.status === 'responded') return { ok: false, error: '이 댓글에는 답글을 쓸 수 없습니다.' }
    // Browsers submit form newlines as CRLF; some Threads comments also store CR.
    const lf = (value: string) => value.replace(/\r\n?/g, '\n')
    if (lf(reply.text ?? '') !== lf(expected.text) || reply.replied_post_id !== expected.draftId) return { ok: false, error: '댓글이나 연결된 초안이 변경됐습니다. 최신 내용을 다시 확인하세요.' }
    if (reply.caution_reason) return { ok: false, error: `주의 댓글(${reply.caution_reason})입니다. 답글을 달려면 먼저 주의를 해제하세요.` }
    if (!answerable(replyLevel(reply))) return { ok: false, error: '대댓글에는 답글을 달지 않습니다.' }
    if (isBlankComment(reply)) return { ok: false, error: '본문 없는 댓글(봇 의심)에는 답글을 달지 않습니다.' }
    const blocked = conversationBlockReason(reply.threads_reply_id) ?? replySyncBlockReason(reply.root_post_id)
    if (blocked) return { ok: false, error: blocked }
    const root = reply.root_post_id ? getPost(reply.root_post_id) : undefined
    if (!root?.threads_media_id || root.status !== 'published') return { ok: false, error: '원글의 게시 정보를 확인할 수 없습니다.' }
    const other = getDb().prepare(`SELECT id FROM posts WHERE type='reply' AND reply_to_threads_id=?
      AND id<>? AND (status<>'rejected' OR publication_uncertain=1 OR (threads_container_id IS NOT NULL AND container_fingerprint IS NULL)) LIMIT 1`)
      .get(reply.threads_reply_id, reply.replied_post_id ?? -1)
    if (other) return { ok: false, error: '이미 연결된 다른 답글이 있습니다. 게시 기록을 먼저 확인하세요.' }
    const previous = reply.replied_post_id ? getPost(reply.replied_post_id) : undefined
    let result: ReturnType<typeof createDraft>
    if (previous) {
      const blocked = mutationBlocked(previous)
      if (blocked) return { ok: false, error: blocked }
      if (previous.content_revision !== expected.revision) return { ok: false, error: '초안이 변경됐습니다. 최신 내용을 다시 확인하세요.' }
      if (previous.type !== 'reply' || previous.reply_to_threads_id !== reply.threads_reply_id || previous.parent_post_id !== root.id) return { ok: false, error: '초안 연결이 올바르지 않습니다.' }
      if (previous.status === 'pending' && previous.text === text.trim() && previous.generated_by === null) result = { ok: true, id: previous.id }
      else {
        const updated = updateDraft(previous.id, { text: text.trim(), topic_tag: previous.topic_tag, link_attachment: previous.link_attachment }, previous.content_revision)
        if (!updated.ok) return updated
        result = { ok: true, id: previous.id }
      }
    } else {
      result = createDraft({ type: 'reply', text: text.trim(), reply_to_threads_id: reply.threads_reply_id, parent_post_id: root.id }, { forceStatus: 'pending' })
    }
    if (result.ok) getDb().prepare("UPDATE incoming_replies SET status='drafted', replied_post_id=? WHERE id=?").run(result.id, replyId)
    return result
  }).immediate()
}

/**
 * 받은 답글에 달 답글 초안을 만든다.
 *
 * **대상 검증이 중요하다**: 내 게시물 트리 안의 답글에만 답할 수 있다 (심사 없이 가능한 범위).
 * `root_post_id` 가 비어 있으면 우리가 소유하지 않은 트리일 수 있으므로 막는다.
 */
export async function draftReplyFor(
  replyId: number,
  /**
   * forceStatus: 사람이 요청한 초안 — 항상 승인 대기.
   * autoPublish: 자동 경로에서 검토 경고 없는 초안을 승인 상태로 만든다 (게시는 게시 잡이 대기열로).
   * 둘 다 없으면 자동 경로의 승인 대기다.
   */
  opts: { forceStatus?: 'pending'; autoPublish?: boolean } = {},
): Promise<DraftReplyResult> {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, error: '답글을 찾을 수 없습니다.' }
  if (reply.is_reply_owned_by_me) return { ok: false, error: '내가 쓴 답글에는 답하지 않습니다.' }
  if (reply.gone_at) return { ok: false, error: 'Threads에서 지워진 댓글입니다.' }
  if (reply.status === 'responded') return { ok: false, error: '이미 답변한 답글입니다.' }
  if (reply.caution_reason) return { ok: false, error: `주의 댓글(${reply.caution_reason})에는 답글을 달지 않습니다.` }
  if (
    reply.status === 'ignored' || reply.is_spam || reply.hidden_at ||
    (reply.hide_status && !['NOT_HUSHED', 'UNHUSHED'].includes(reply.hide_status))
  ) return { ok: false, error: '무시, 스팸 또는 숨김 처리된 답글에는 초안을 만들 수 없습니다.' }
  const level = replyLevel(reply)
  if (!answerable(level)) return { ok: false, error: '대댓글에는 답글을 달지 않습니다.' }
  if (isBlankComment(reply)) return { ok: false, error: '글도 사진도 없어 답할 내용이 없습니다.' }
  // 판정 뒤에 늘어난 규칙도 막는다 — 수집 때 applyCautionRules 가 표시하기 전이라도. 사람이 해제했으면 따른다.
  const ruled = reply.caution_cleared_at ? null : cautionRule(reply.text ?? '')
  if (ruled) return { ok: false, error: `주의 댓글(${ruled})에는 답글을 달지 않습니다.` }
  const contextBlocked = conversationBlockReason(reply.threads_reply_id) ?? replySyncBlockReason(reply.root_post_id)
  if (contextBlocked) return { ok: false, error: contextBlocked }
  if (!opts.forceStatus && reply.spam_score === null) return { ok: false, error: '스팸 여부가 미확인인 댓글은 자동 응답하지 않습니다.' }
  if (!opts.forceStatus && !getDb().prepare(`SELECT 1 FROM incoming_replies WHERE id=? AND ${recentReplySql()}`).get(replyId)) {
    return { ok: false, skipped: true, error: '오래된 댓글은 자동 응답하지 않습니다. 직접 확인한 뒤 초안을 요청하세요.' }
  }

  // 이미 초안이 있으면 중복 생성하지 않는다 (버튼을 두 번 눌러도 안전하게)
  if (reply.replied_post_id) {
    const existing = getPost(reply.replied_post_id)
    if (existing && existing.status !== 'rejected') {
      return { ok: false, error: `이미 초안 #${existing.id} 이 있습니다.` }
    }
  }

  if (!reply.root_post_id) {
    return { ok: false, error: '내 게시물 트리에 속하지 않아 답글을 달 수 없습니다.' }
  }
  const root = getPost(reply.root_post_id)
  if (!root?.threads_media_id || root.status !== 'published') {
    return { ok: false, error: '원글 정보가 없어 답글 대상을 지정할 수 없습니다.' }
  }

  const history = conversationHistory(reply)
  const persona = getPersona()
  const contextSnapshot = JSON.stringify({ history, persona })
  // 댓글에 단 사진도 함께 본다. sharp 까지 끌고 오므로 사진이 있을 때만 불러온다
  const media = hasCommentMedia(reply.media_type)
    ? { label: commentMediaLabel(reply.media_type)!, image: await (await import('@/lib/media/comment-image')).commentImageInput(reply.media_url) }
    : undefined
  const input = {
    rootText: root.text,
    rootKind: root.kind,
    replyText: reply.text ?? '',
    authorUsername: reply.author_username,
    history,
    persona,
    declined: recentDeclinedReplies(),
    recentMine: recentOwnReplies(),
    media,
    commentedAt: reply.timestamp ?? reply.fetched_at,
    turn: replyTurn(level, reply.text ?? '', history),
  }
  let gen = await generateReplyText(input)
  // 자동 게시 경로에서는 사람이 승인하지 않는다 (2026-12-13 사용자) — 검토 사유가 붙으면 그 사유를 알려 주고 다시 쓰게 한다.
  // 그래도 걸리면 승인 대기로 쌓아 두지 않고 이 댓글은 건너뛴다.
  const unattended = !opts.forceStatus && opts.autoPublish === true
  for (let attempt = 0; unattended && gen.ok && !gen.skip && !gen.mocked && gen.reviewReason && attempt < REPLY_REWRITES; attempt++) {
    logInfo('replies', '검토 사유가 있어 답글을 다시 씁니다', { replyId, attempt: attempt + 1, reason: gen.reviewReason })
    gen = await generateReplyText({ ...input, rewrite: { text: gen.text, reason: gen.reviewReason } })
  }
  if (unattended && gen.ok && !gen.skip && !gen.mocked && gen.reviewReason) {
    gen = { ok: true, text: '', mocked: false, skip: true, reason: `${REPLY_REWRITES}번 다시 써도 고치지 못해 답글을 달지 않습니다: ${gen.reviewReason}`.slice(0, 500) }
  }
  if (!gen.ok && gen.outcome !== 'unknown' && gen.outcome !== 'invalid_output') return { ok: false, error: gen.error }
  const inspectionError = gen.ok ? '' : `Claude ${gen.outcome}: ${gen.error} 자동 재시도를 중단했습니다. 비용이 발생했을 수 있습니다. 빈 답글을 직접 작성하거나 초기화한 뒤 다시 생성을 요청하세요.`

  // Generation yields to manual actions and other workers; recheck under the write lock.
  const db = getDb()
  const created = db.transaction((): ReturnType<typeof createDraft> | { ok: false; skipped: true; error: string } => {
    const current = getReply(replyId)
    const currentRoot = getPost(root.id)
    const fields = [
      'status', 'replied_post_id', 'is_spam', 'hidden_at', 'hide_status',
      'is_reply_owned_by_me', 'text', 'threads_reply_id', 'root_post_id',
      'parent_reply_id', 'author_username', 'spam_score', 'caution_reason',
    ] as const
    if (
      !current || fields.some((key) => current[key] !== reply[key]) ||
      !currentRoot || currentRoot.threads_media_id !== root.threads_media_id ||
      currentRoot.text !== root.text || currentRoot.status !== root.status ||
      JSON.stringify({ history: conversationHistory(current), persona: getPersona() }) !== contextSnapshot
    ) return { ok: false, error: '생성 중 답글 상태가 변경되었습니다. 다시 확인해 주세요.' }
    const contextBlocked = conversationBlockReason(current.threads_reply_id) ?? replySyncBlockReason(current.root_post_id)
    if (contextBlocked) return { ok: false, error: contextBlocked }

    if (current.replied_post_id) {
      const existing = getPost(current.replied_post_id)
      if (existing && existing.status !== 'rejected') {
        return { ok: false, error: `이미 초안 #${existing.id} 이 있습니다.` }
      }
    }
    if (gen.ok && gen.skip) {
      const reason = gen.reason || '추가 응답이 필요하지 않은 대화입니다.'
      db.prepare("UPDATE incoming_replies SET status='ignored', skip_reason=? WHERE id=?").run(reason, replyId)
      cancelReplyDrafts(reply.threads_reply_id, reason)
      logInfo('replies', '답글 생략', { replyId, reason })
      return { ok: false, skipped: true, error: reason }
    }

    // reply_to_id 에 **답글 ID** 를 넣는다 — 원글이 아니라 그 사람 답글에 붙어야 대화가 된다
    const draft = createDraft({
      type: 'reply',
      text: gen.ok ? gen.text : '',
      media_type: 'TEXT',
      reply_to_threads_id: reply.threads_reply_id,
      parent_post_id: root.id,
      generated_by: gen.ok && gen.mocked ? 'mock' : 'ai',
    }, { allowEmpty: !gen.ok, forceStatus: !opts.forceStatus && opts.autoPublish && gen.ok && !gen.mocked && !gen.reviewReason ? 'approved' : 'pending' })
    if (!draft.ok) return draft

    db.prepare("UPDATE incoming_replies SET status='drafted', replied_post_id=? WHERE id=?")
      .run(draft.id, replyId)
    const review = gen.ok ? (gen.reviewReason ? `검토 필요: ${gen.reviewReason}` : '') : inspectionError
    if (review) db.prepare('UPDATE posts SET error=? WHERE id=?').run(review, draft.id)
    // 되물음으로 끝낸 답글 — 상대가 답하면 한 번 더 답한다 (reply-level 'answer')
    if (gen.ok && gen.asked) db.prepare('UPDATE posts SET asks_back=1 WHERE id=?').run(draft.id)
    return draft
  }).immediate()
  if (!created.ok) return created
  if (!gen.ok) return { ok: false, postId: created.id, error: inspectionError }
  if (getPost(created.id)?.status === 'approved') logInfo('replies', `답글 #${created.id} 자동 승인 (답글 자동 게시)`, { replyId })

  logInfo('replies', `답글 초안 #${created.id} (답글 ${replyId} 에 대한 답)`, {
    mocked: gen.mocked,
    length: [...gen.text].length,
  })
  return { ok: true, postId: created.id, text: gen.text, mocked: gen.mocked, ...(gen.reviewReason ? { reviewReason: gen.reviewReason } : {}) }
}

/**
 * 이번 답글의 차례 (2026-11-19 사용자).
 * - 내 되물음에 상대가 답한 대댓글이면 마무리(close) — 다시 묻지 않는다.
 * - 내 글에 직접 달린, 내용 있는 댓글이면 세 번에 한 번쯤 되묻는다(ask). 스하리 인사나 한두 마디 반응에는 묻지 않는다.
 */
export function replyTurn(level: ReturnType<typeof replyLevel>, text: string, history: { from: 'me' | 'them' }[], random: () => number = Math.random): 'ask' | 'close' | undefined {
  if (level === 'answer') return 'close'
  if (level !== 'comment' || isSharari(text) || history.some((h) => h.from === 'me')) return undefined
  const letters = [...text.replace(/[^\p{L}\p{N}]/gu, '')].length
  return letters >= 10 && random() < 1 / 3 ? 'ask' : undefined
}

/** 내가 최근에 단(또는 달려고 둔) 답글. 연달아 만드는 초안끼리도 표현이 겹치지 않게 대기 중인 것도 넣는다. */
export function recentOwnReplies(limit = 10): string[] {
  // 페르소나를 바꾸기 전 답글(예전 반말 말투)은 본보기로 넣지 않는다 (2026-12-13 대개편)
  return (getDb().prepare(`SELECT text FROM posts WHERE type='reply' AND status IN ('pending','approved','publishing','published')
    AND trim(text)<>'' AND julianday(created_at) >= julianday(?) ORDER BY id DESC LIMIT ?`).all(personaSince(), limit) as { text: string }[]).map((r) => r.text)
}

/**
 * 사람이 사유를 적고 거절한 답글. 다음 초안에 '이런 답글은 피한다' 로 넘긴다.
 * 사유 없이 거절한 것은 넘기지 않는다 — 그건 "이 댓글엔 답하지 않겠다" 일 뿐 답글이 나빴다는 뜻이 아니다.
 */
export function recentDeclinedReplies(limit = 8): DeclinedReply[] {
  return getDb().prepare(`SELECT i.text AS comment, p.text AS reply, i.decline_reason AS reason
    FROM incoming_replies i JOIN posts p ON p.id=i.replied_post_id
    WHERE i.declined_at IS NOT NULL AND trim(COALESCE(i.decline_reason,''))<>'' AND trim(p.text)<>''
      AND julianday(i.declined_at) >= julianday(?)
    ORDER BY i.declined_at DESC, i.id DESC LIMIT ?`).all(personaSince(), limit) as DeclinedReply[]
}

export type RequestedDraftResult = DraftReplyResult & { flagged?: 'spam' | 'caution' }

/**
 * 사람이 '답글 초안 모두 만들기' 로 요청한 댓글 하나의 초안을 만든다.
 *
 * 수집 때 판정은 한 번에 몇 개씩만 하므로 판정 전인 댓글이 남아 있다. 판정 없이 초안을 만들면 모델만 알아보는
 * 돌려 말한 만남·연락처 요청에 답글을 달 수 있어, 먼저 판정하고 스팸·주의면 초안을 만들지 않는다.
 * 판정에 실패하면(확신도 없음) 초안도 만들지 않는다 — 카드의 '답글 초안' 으로 사람이 직접 요청할 수 있다.
 */
export async function draftRequestedReply(replyId: number): Promise<RequestedDraftResult> {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, error: '답글을 찾을 수 없습니다.' }
  if (reply.spam_score === null && reply.status === 'new' && !reply.is_spam && reply.text?.trim()) {
    const verdict = await scoreSpam(reply.text)
    getDb().transaction(() => recordSpamVerdict({ id: reply.id, text: reply.text!, threads_reply_id: reply.threads_reply_id }, verdict)).immediate()
    if (verdict.caution && !reply.caution_cleared_at) return { ok: false, flagged: 'caution', error: `주의 댓글(${verdict.caution})로 판정해 답글을 달지 않습니다.` }
    if (verdict.is_spam) return { ok: false, flagged: 'spam', error: `스팸으로 판정해 답글을 달지 않습니다: ${verdict.reason}` }
    if (verdict.score === null) return { ok: false, error: `스팸 여부를 판정하지 못해 초안을 만들지 않았습니다: ${verdict.reason}` }
  }
  return draftReplyFor(replyId, { forceStatus: 'pending' })
}

/**
 * 답글 승인 큐의 '다시 생성'. 이 댓글에는 답하되 초안만 바꾸고 싶을 때 쓴다 (거절은 '응답 거절').
 *
 * 지금 초안을 취소하고 댓글을 생성 대기로 돌린다. 새 초안은 부른 쪽이 대기열에 넣는다 — 만들지 못하면 댓글은
 * 생성 대기로 남는다. 답하려던 댓글이니 응답 안 함으로 보내지 않는다.
 */
export function regenerateReplyDraft(postId: number, expectedRevision: number): { ok: true; replyId: number } | { ok: false; error: string } {
  const post = getPost(postId)
  if (!post || post.type !== 'reply' || !post.reply_to_threads_id) return { ok: false, error: '답글 초안을 찾을 수 없습니다.' }
  if (post.content_revision !== expectedRevision) return { ok: false, error: '초안이 변경됐습니다. 새 내용을 확인하세요.' }
  if (!['draft', 'pending', 'approved'].includes(post.status) || post.generation_token || post.publish_requested_at) return { ok: false, error: '다시 만들 수 없는 상태입니다.' }
  const reply = getDb().prepare('SELECT * FROM incoming_replies WHERE threads_reply_id=?').get(post.reply_to_threads_id) as IncomingReplyRow | undefined
  if (!reply || reply.replied_post_id !== post.id || reply.status !== 'drafted') return { ok: false, error: '이 초안이 댓글의 현재 답글 초안이 아닙니다. 댓글 관리에서 확인하세요.' }
  const reset = resetReply(reply.id)
  return reset.ok ? { ok: true, replyId: reply.id } : { ok: false, error: reset.message }
}

/**
 * 답할 가치가 있는 답글에 초안을 한꺼번에 만든다.
 *
 * 지금은 앱에서 부르지 않는다 — 수집할 때 초안을 만들지 않고, 사람이 버튼으로 요청한 댓글만
 * `draftRequestedReply` 로 만든다. 자동 경로의 안전 검사를 테스트가 이 함수로 확인한다.
 *
 * 스팸은 건너뛴다. **한 주기에 만드는 개수를 제한한다** — 답글 20개가 한꺼번에 들어오면
 * 승인 큐가 초안으로 뒤덮여 사람이 검토를 포기하게 된다.
 */
export async function draftPendingReplies(limit = 5, opts: { autoPublish?: boolean } = {}): Promise<DraftReplyResult[]> {
  limit = Math.max(0, Math.min(AUTO_DRAFT_SAFETY_CAP, Math.trunc(limit) || 0))
  const targets = getDb()
    .prepare(
      `SELECT * FROM incoming_replies i
        WHERE status='new'
          AND is_reply_owned_by_me = 0
           AND is_spam = 0
           AND spam_score IS NOT NULL
           AND ${recentReplySql()}
          AND text IS NOT NULL AND trim(text) <> ''
          AND root_post_id IS NOT NULL
          AND hidden_at IS NULL
          AND caution_reason IS NULL
          AND gone_at IS NULL
           AND (hide_status IS NULL OR hide_status IN ('NOT_HUSHED','UNHUSHED'))
           AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.id=i.replied_post_id AND p.status<>'rejected')
        ORDER BY COALESCE(timestamp, fetched_at)`,
    )
    .all() as IncomingReplyRow[]

  const out: DraftReplyResult[] = []
  for (const t of targets) {
    if (out.length >= limit) break
    if (conversationBlockReason(t.threads_reply_id) || replySyncBlockReason(t.root_post_id)) continue
    // 대댓글에는 답하지 않는다 — 한도를 쓰지 않고 건너뛴다. 내 되물음에 답한 대댓글(answer)만 한 번 더 답한다
    if (!answerable(replyLevel(t))) continue
    const r = await draftReplyFor(t.id, { autoPublish: opts.autoPublish })
    out.push(r)
    if (!r.ok && !r.skipped) logWarn('replies', `답글 초안 실패 (답글 ${t.id}): ${r.error}`)
  }
  return out
}

/* ── 수동 조작 ────────────────────────────────────────────── */

/** 답글 숨기기/해제. 사람이 버튼을 눌러야만 실행된다 (자동 숨김 없음). */
export async function hideReply(
  replyId: number,
  hide: boolean,
): Promise<{ ok: boolean; message: string }> {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, message: '답글을 찾을 수 없습니다.' }
  let note = ''
  if (hide) note = getDb().transaction(() => {
    getDb().prepare("UPDATE incoming_replies SET status=CASE WHEN status='responded' THEN status ELSE 'ignored' END WHERE id=?").run(replyId)
    return cancellationNote(cancelReplyDrafts(reply.threads_reply_id, '숨기기 요청으로 예약 답글을 취소했습니다.'))
  }).immediate()

  try {
    await manageReply(reply.threads_reply_id, hide)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, message: `${hide ? '자동 응답은 중단했지만 Threads 숨기기에 실패했습니다' : '숨김 해제에 실패했습니다'}: ${msg}${note}` }
  }

  getDb()
    .prepare(
      hide
        ? `UPDATE incoming_replies SET hidden_at=${SQL_NOW}, hide_status='HIDDEN' WHERE id=?`
        : `UPDATE incoming_replies SET hidden_at=NULL, hide_status='UNHUSHED' WHERE id=?`,
    )
    .run(replyId)

  logInfo('replies', `답글 ${hide ? '숨김' : '숨김 해제'} (${replyId})`, {
    author: reply.author_username,
  })
  return {
    ok: true,
    message: hide
      ? `숨겼습니다. 중첩 답글도 함께 숨겨집니다.${note}`
      : '숨김을 해제했습니다. 취소된 답글은 자동으로 다시 게시하지 않습니다.',
  }
}

/** 대응하지 않기로 표시. 목록에서 걸러 내는 용도. */
export function ignoreReply(replyId: number): { ok: boolean; message: string } {
  return getDb().transaction(() => {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, message: '답글을 찾을 수 없습니다.' }
  const res = getDb()
    .prepare(`UPDATE incoming_replies SET status='ignored', skip_reason=NULL,
      caution_cleared_at=${SQL_NOW}, is_spam=0,
      caution_reason=NULL WHERE id=? AND status <> 'responded'`)
    .run(replyId)
  return res.changes === 1
    ? { ok: true, message: `응답하지 않도록 표시했습니다.${cancellationNote(cancelReplyDrafts(reply.threads_reply_id, '무시한 댓글의 예약 답글을 취소했습니다.'))}` }
    : { ok: false, message: '이미 답변한 답글은 무시할 수 없습니다.' }
  }).immediate()
}

/** 무시/초안 상태를 되돌린다. */
export function resetReply(replyId: number): { ok: boolean; message: string } {
  return getDb().transaction(() => {
  const reply = getReply(replyId)
   if (!reply || (!['ignored', 'drafted'].includes(reply.status) && !reply.is_spam && !reply.caution_reason)) return { ok: false, message: '되돌릴 수 없는 상태입니다.' }
   if (reply.hidden_at || (reply.hide_status && !['NOT_HUSHED','UNHUSHED'].includes(reply.hide_status))) return { ok: false, message: 'Threads의 숨김을 해제한 뒤 다시 확인하세요.' }
  if (hasObservedOwnedAnswer(reply.threads_reply_id)) return { ok: false, message: 'Threads에서 이미 답변한 댓글은 되돌릴 수 없습니다.' }
  const sent = getDb().prepare("SELECT 1 FROM posts WHERE type='reply' AND reply_to_threads_id=? AND (status='published' OR publication_uncertain=1 OR (threads_container_id IS NOT NULL AND container_fingerprint IS NULL)) LIMIT 1").get(reply.threads_reply_id)
  if (sent) return { ok: false, message: '이미 게시했거나 결과 확인이 필요한 답글입니다. 새 답글을 만들기 전에 Threads에서 확인하세요.' }
  const cancelled = cancelReplyDrafts(reply.threads_reply_id, '다시 확인하기 위해 기존 답글 초안을 취소했습니다.')
  if (cancelled.unconfirmed) return { ok: false, message: '전송 중인 답글의 결과를 먼저 확인하세요.' }
  const res = getDb()
    .prepare(`UPDATE incoming_replies SET status='new', replied_post_id=NULL, declined_at=NULL, decline_reason=NULL, skip_reason=NULL,
      is_spam=0, caution_reason=NULL, caution_cleared_at=${SQL_NOW} WHERE id=? AND status<>'responded'`)
    .run(replyId)
  return res.changes === 1
    ? { ok: true, message: `${reply.declined_at ? '응답 거절을 풀고 생성 대기로' : '미확인으로'} 되돌렸습니다. 기존 초안은 재사용하지 않습니다.${cancellationNote(cancelled)}` }
    : { ok: false, message: '되돌릴 수 없는 상태입니다.' }
  }).immediate()
}

/**
 * 스팸 표시를 사람이 뒤집는다.
 *
 * 필요한 이유: 판정이 틀렸을 때 되돌릴 방법이 없으면 그 답글은 초안 대상에서
 * 영구히 빠진다 (초안 대상은 `is_spam=0` 만 본다).
 */
export function markSpam(replyId: number, isSpam: boolean): { ok: boolean; message: string } {
  return getDb().transaction(() => {
  const reply = getReply(replyId)
  if (!reply) return { ok: false, message: '답글을 찾을 수 없습니다.' }
  const res = getDb()
    .prepare(`UPDATE incoming_replies SET is_spam=@spam, spam_score=@spam, spam_reason=@reason,
      status=CASE WHEN @spam AND status<>'responded' THEN 'ignored' ELSE status END WHERE id=@id`)
    .run({ spam: isSpam ? 1 : 0, reason: isSpam ? '사람이 스팸으로 표시했습니다.' : '사람이 스팸이 아니라고 표시했습니다.', id: replyId })
  return res.changes === 1
    ? { ok: true, message: isSpam ? `스팸으로 표시했습니다.${cancellationNote(cancelReplyDrafts(reply.threads_reply_id, '스팸 댓글의 예약 답글을 취소했습니다.'))}` : '스팸 표시를 해제했습니다. 취소된 답글은 자동 재개하지 않습니다.' }
    : { ok: false, message: '답글을 찾을 수 없습니다.' }
  }).immediate()
}
