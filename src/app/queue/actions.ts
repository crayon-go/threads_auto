'use server'

/**
 * AI 생성 관련 Server Action.
 *
 * ⚠️ 여기서 부르는 생성은 **수십 초 걸린다** (adaptive thinking + 비전). 버튼 쪽에서
 * 진행 상태를 반드시 보여 줘야 사용자가 두 번 누르지 않는다.
 * 이미지 변형(114초)은 이 경로에서 절대 실행되지 않는다 — 잡에서 미리 만들어 둔 변형본만 쓴다.
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import {
  ANGLES,
  generateNewPost,
  generateSelfThreadText,
  regeneratePost,
  suggestTopicTag,
  type MediaPlan,
  type PostAngle,
} from '@/lib/services/content-generator'
import { createSelfThread } from '@/lib/services/composer'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { logInfo } from '@/lib/activity-log'
import { VOICES, type VoiceKey } from '@/lib/services/voice'
import { setSettings } from '@/lib/settings'
import { getDb } from '@/lib/db'
import { getPost } from '@/lib/services/queue'
import { getPersona } from '@/lib/services/persona'
import { reviewDraft } from '@/lib/services/content-quality'

export type ActionResult = { ok: boolean; message: string; postId?: number }

function revalidateAll() {
  revalidatePath('/queue')
  revalidatePath('/reply-queue')
  revalidatePath('/posts')
  revalidatePath('/')
}

const ANGLE_KEYS = Object.keys(ANGLES) as [PostAngle, ...PostAngle[]]
const VOICE_KEYS = Object.keys(VOICES) as [VoiceKey, ...VoiceKey[]]

const generateSchema = z.object({
  // 빈 문자열 = 무작위로 고르게 둔다
  angle: z.enum(ANGLE_KEYS, { error: '글의 결 값이 올바르지 않습니다.' }).nullable(),
  // 빈 문자열 = 결·사진 유무를 보고 서버가 고른다
  voice: z.enum(VOICE_KEYS, { error: '말투 값이 올바르지 않습니다.' }).nullable(),
  media: z.enum(['auto', 'none', 'video', '1', '2', '3'], {
    error: '첨부 방식 값이 올바르지 않습니다.',
  }),
  extra: z.string().trim().max(500, '추가 지시는 500자 이하로 입력하세요.').nullable(),
})

export type GenerateDefaults = { angle: string; voice: string; media: string }

/**
 * 생성 패널의 선택값을 고르는 즉시 저장한다. 제출 때만 저장하면 "첨부를 자동으로 바꾸고
 * 새로고침" 한 경우 다시 '텍스트만' 으로 돌아간다 — 사용자가 실제로 겪은 일이다.
 * 검증은 generateSchema 와 같은 enum 으로 한다. 어긋나는 값은 조용히 무시한다.
 */
export async function rememberGenerateOptions(patch: Partial<GenerateDefaults>): Promise<void> {
  const next: Partial<Record<'generate_angle' | 'generate_voice' | 'generate_media', string>> = {}
  if (patch.angle !== undefined && (patch.angle === '' || (ANGLE_KEYS as string[]).includes(patch.angle))) {
    next.generate_angle = patch.angle
  }
  if (patch.voice !== undefined && (patch.voice === '' || (VOICE_KEYS as string[]).includes(patch.voice))) {
    next.generate_voice = patch.voice
  }
  if (patch.media !== undefined && generateSchema.shape.media.safeParse(patch.media).success) {
    next.generate_media = patch.media
  }
  if (Object.keys(next).length) setSettings(next)
}

function toMediaPlan(v: string): MediaPlan {
  if (v === '1' || v === '2' || v === '3') return Number(v) as 1 | 2 | 3
  return v as 'auto' | 'none' | 'video'
}

/** 승인 큐의 "AI 생성" 버튼. 새 초안을 하나 만들어 큐에 넣는다. */
export async function generatePostAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = generateSchema.safeParse({
    angle: emptyToNull(formData.get('angle')),
    voice: emptyToNull(formData.get('voice')),
    media: String(formData.get('media') ?? 'none'),
    extra: emptyToNull(formData.get('extra')),
  })
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '입력값을 확인하세요.' }
  }
  const { angle, voice, media, extra } = parsed.data

  const result = await generateNewPost({
    angle: angle ?? undefined,
    voice: voice ?? undefined,
    media: toMediaPlan(media),
    extraInstruction: extra ?? undefined,
    // 생성된 글은 사람이 반드시 한 번 본다. 자동 게시 모드여도 수동 생성은 큐에 세운다.
    forceStatus: 'pending',
  })
  revalidateAll()

  if (!result.ok) return { ok: false, postId: result.postId, message: `생성 실패: ${result.error}` }
  if (result.reviewReasons?.length) return { ok: true, message: `초안을 만들었지만 확인이 필요해 승인 대기로 남겼습니다. ${result.reviewReasons.join(' / ')} (#${result.postId})` }
  return {
    ok: true,
    message: result.mocked
      ? `목업 초안을 만들었습니다 (#${result.postId}). Claude 키가 없어 실제 문장은 생성되지 않았습니다.`
      : `${ANGLES[result.angle].label} 글을 ${VOICES[result.voice].label} 말투로 생성했습니다. (#${result.postId})`,
  }
}

/** 이미 있는 초안의 본문을 다시 생성한다. 붙어 있는 미디어는 그대로 둔다. */
export async function regenerateAction(
  postId: number,
  opts: { angle?: PostAngle; voice?: VoiceKey; extra?: string; expectedRevision: number },
): Promise<ActionResult> {
  if (!Number.isInteger(opts.expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 생성하세요.' }
  const result = await regeneratePost(postId, {
    angle: opts.angle,
    voice: opts.voice,
    extraInstruction: opts.extra,
    expectedRevision: opts.expectedRevision,
  })
  revalidateAll()
  if (!result.ok) return { ok: false, message: `재생성 실패: ${result.error}` }
  if (result.reviewReasons?.length) return { ok: true, message: `다시 썼습니다. 확인 후 승인해 주세요. ${result.reviewReasons.join(' / ')}` }
  return {
    ok: true,
    message: result.mocked
      ? '목업 문장으로 채웠습니다. Claude 키를 설정하세요.'
      : `${ANGLES[result.angle].label} 결 · ${VOICES[result.voice].label} 말투로 다시 썼습니다.`,
  }
}

/** 게시된 내 글에 이어쓸 초안을 AI로 만든다 (게시물 화면). */
export async function generateSelfThreadAction(parentPostId: number): Promise<ActionResult> {
  const gen = await generateSelfThreadText(parentPostId)
  if (!gen.ok) return { ok: false, message: `생성 실패: ${gen.error}` }

  const created = getDb().transaction(() => {
    const parent = getPost(parentPostId)
    const persona = getPersona()
    if (!parent || JSON.stringify([parent, persona]) !== gen.context) {
      return { ok: false as const, error: '생성 후 원글 또는 인물 설정이 변경됐습니다. 최신 내용을 확인해 주세요.' }
    }
    const recent = (getDb().prepare(`SELECT text FROM posts WHERE (id=? OR parent_post_id=?)
      AND type IN ('post','self_thread') AND text<>'' AND status<>'rejected' AND generated_by IS NOT 'mock'
      ORDER BY id DESC LIMIT 21`).all(parentPostId, parentPostId) as { text: string }[]).map((post) => post.text)
    const reviewReasons = [...new Set([...gen.reviewReasons, ...reviewDraft(gen.text, recent,
      [parent.text, persona.job, persona.bio].filter(Boolean).join('\n'), { needsReview: false })])]
    const saved = createSelfThread(parentPostId, gen.text, gen.mocked ? 'mock' : 'ai')
    if (!saved.ok) return saved
    if (reviewReasons.length) getDb().prepare('UPDATE posts SET error=? WHERE id=?').run(`검토 필요: ${reviewReasons.join(' / ')}`, saved.id)
    return { ...saved, reviewReasons }
  }).immediate()
  if (!created.ok) return { ok: false, message: created.error }

  logInfo('generator', `이어쓰기 초안 생성 #${created.id}`, { parent: parentPostId })
  revalidateAll()
  return {
    ok: true,
    postId: created.id,
    message: gen.mocked
      ? `목업 이어쓰기 초안을 만들었습니다 (#${created.id}).`
      : created.reviewReasons.length
        ? `이어쓰기 초안을 만들었지만 확인이 필요합니다: ${created.reviewReasons.join(' / ')} (#${created.id})`
        : `이어쓰기 초안을 만들었습니다. 메시지 승인 큐에서 확인하세요. (#${created.id})`,
  }
}

/** 수동 작성 화면의 "태그 제안" — 본문을 보고 topic_tag 를 하나 제안한다. */
export async function suggestTagAction(
  text: string,
): Promise<{ ok: true; tag: string | null } | { ok: false; message: string }> {
  if (!isClaudeConfigured()) {
    return { ok: false, message: 'Claude 키가 설정되지 않았습니다.' }
  }
  const r = await suggestTopicTag(text)
  if (!r.ok) return { ok: false, message: r.error }
  if (!r.tag) return { ok: false, message: '쓸 수 있는 태그를 만들지 못했습니다.' }
  return { ok: true, tag: r.tag }
}

function emptyToNull(v: FormDataEntryValue | null): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  return s === '' ? null : s
}
