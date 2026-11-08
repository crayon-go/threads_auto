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
  generateSelfThreadText,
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
import { isUploadKey } from '../../lib/media/upload-rules'
import { savePostFeedback, type FeedbackKind } from '@/lib/services/post-feedback'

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
  // 사진은 항상 1장이다. person = 인물 있는 사진, scene = 인물 없는 사진
  media: z.enum(['auto', 'none', 'video', 'person', 'scene'], {
    error: '첨부 방식 값이 올바르지 않습니다.',
  }),
  extra: z.string().trim().max(500, '추가 지시는 500자 이하로 입력하세요.').nullable(),
  topics: z.coerce.number().int().min(1, '주제는 1~10개입니다.').max(10, '주제는 1~10개입니다.'),
})

export type GenerateDefaults = { angle: string; voice: string; media: string }

export async function feedbackAction(postId: number, revision: number, kind: FeedbackKind, note = ''): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0 || !Number.isInteger(revision)) return { ok: false, message: '글 번호와 버전을 확인하세요.' }
  const result = savePostFeedback(postId, revision, kind, note)
  revalidatePath('/queue')
  return result
}

export async function rewriteExpressionAction(postId: number, revision: number, kind: FeedbackKind, note = ''): Promise<ActionResult> {
  if (kind === 'topic_like') return { ok: false, message: '고칠 표현을 선택하세요.' }
  const { getPost } = await import('@/lib/services/queue')
  if (getPost(postId)?.kind === 'coupang') return { ok: false, message: "쿠팡글은 '수정' 으로 고치거나 쿠팡 파트너스의 '다른 상품으로' 로 다시 고릅니다." }
  const saved = await feedbackAction(postId, revision, kind, note)
  if (!saved.ok) return saved
  const { prepareTopicRewrite } = await import('@/lib/services/post-candidates')
  const prepared = prepareTopicRewrite(postId, revision)
  if (!prepared.ok) return { ok: false, message: prepared.error }
  const { requestRegenerate } = await import('@/lib/services/background-work')
  const result = await requestRegenerate(postId, { expectedRevision: prepared.revision, preserveTopic: true,
    extraInstruction: `표현 개선 요청: ${kind === 'expression_cliche' ? '뻔한 표현을 줄이기' : kind === 'expression_forced' ? '억지 의미·반전을 줄이기' : '어색한 표현을 자연스럽게 고치기'}. ${note}` })
  revalidateAll()
  return result.ok ? { ok: true, message: '소재와 첨부를 유지하고 이 스타일의 표현을 다시 쓰고 있습니다.' } : { ok: false, message: result.error }
}

export async function cancelCandidateBatchAction(batchId: number): Promise<ActionResult> {
  if (!Number.isSafeInteger(batchId) || batchId <= 0) return { ok: false, message: '유효한 묶음 번호가 필요합니다.' }
  const { cancelCandidateBatch } = await import('@/lib/services/candidate-progress')
  const result = cancelCandidateBatch(batchId)
  revalidateAll()
  return result
}

/** Acknowledge a completed batch's exact error without deleting any generated drafts. */
export async function dismissBatchErrorAction(batchId: number, expectedError: string): Promise<ActionResult> {
  if (!Number.isSafeInteger(batchId) || batchId <= 0 || typeof expectedError !== 'string' || !expectedError) {
    return { ok: false, message: '닫을 알림을 확인할 수 없습니다.' }
  }
  const result = getDb().prepare(`UPDATE candidate_batches SET last_error=NULL
    WHERE id=? AND finished_at IS NOT NULL AND last_error=?`).run(batchId, expectedError)
  revalidatePath('/queue')
  return result.changes ? { ok: true, message: '실패 알림을 닫았습니다. 생성된 글은 유지됩니다.' }
    : { ok: false, message: '알림이 변경됐습니다. 화면을 새로고침해 확인하세요.' }
}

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

function toMediaPlan(v: string): { media: MediaPlan; subject?: 'person' | 'scene' } {
  if (v === 'person' || v === 'scene') return { media: 1, subject: v }
  return { media: v as 'auto' | 'none' | 'video' }
}

/** 승인 큐의 "AI 생성" 버튼. 새 초안을 하나 만들어 큐에 넣는다. */
export async function generatePostAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const requestKey = formData.get('request_id')
  if (!isUploadKey(requestKey)) return { ok: false, message: '생성 요청 번호가 없습니다. 화면을 새로고침하고 다시 시도하세요.' }
  const parsed = generateSchema.safeParse({
    angle: emptyToNull(formData.get('angle')),
    voice: emptyToNull(formData.get('voice')),
    media: String(formData.get('media') ?? 'none'),
    extra: emptyToNull(formData.get('extra')),
    topics: formData.get('topics') ?? '1',
  })
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '입력값을 확인하세요.' }
  }
  const { angle, media, extra, topics } = parsed.data
  void parsed.data.voice // 말투는 주제마다 스타일 5개로 다르게 쓰므로 하나로 정하지 않는다

  // 주제마다 스타일이 다른 글 5개 — 서버가 뒤에서 둘씩 만들고, 다 되면 주제마다 하나를 고른다
  const { requestCandidates, STYLES_PER_TOPIC } = await import('@/lib/services/post-candidates')
  const r = requestCandidates({ topics, angle: angle ?? undefined, ...toMediaPlan(media), extra: extra ?? undefined, requestKey })
  try { revalidateAll() } catch { /* The durable request receipt already records acceptance. */ }
  if (!r.ok) return { ok: false, message: r.error }
  if (r.reused) return { ok: true, message: `이미 접수된 주제 묶음 #${r.batchId}입니다. 추가 생성 없이 기존 결과를 확인했습니다.` }
  return { ok: true, message: `주제 ${topics}개를 만들고 있습니다 (주제마다 스타일 ${STYLES_PER_TOPIC}개).` }
}

/**
 * 이미 있는 초안의 본문을 다시 생성한다. 붙어 있는 미디어는 그대로 둔다.
 * 30~60초를 기다리지 않는다 — 생성 표시만 잡고 돌아가고 서버가 뒤에서 쓴다 (그동안 다른 버튼을 그대로 쓴다).
 */
export async function regenerateAction(
  postId: number,
  opts: { angle?: PostAngle; voice?: VoiceKey; extra?: string; expectedRevision: number },
): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || !Number.isInteger(opts.expectedRevision)) return { ok: false, message: '화면을 새로고침하고 다시 생성하세요.' }
  const { requestRegenerate } = await import('@/lib/services/background-work')
  const r = await requestRegenerate(postId, {
    angle: opts.angle,
    voice: opts.voice,
    extraInstruction: opts.extra,
    expectedRevision: opts.expectedRevision,
  })
  revalidateAll()
  return r.ok ? { ok: true, message: '본문을 다시 쓰고 있습니다.' } : { ok: false, message: `재생성 실패: ${r.error}` }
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

/**
 * 이 스타일로 승인(또는 바로 게시) — 사진을 이 글로 옮기고 같은 주제의 나머지 스타일은 지운 뒤 승인한다.
 * 어떤 스타일을 골랐는지 기록에 남는다.
 */
export async function approveVariantAction(postId: number, publish: boolean): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { chooseVariant } = await import('@/lib/services/post-candidates')
  const chosen = chooseVariant(postId)
  if (!chosen.ok) { revalidateAll(); return { ok: false, message: chosen.error } }
  const { approveAction, publishNowAction } = await import('../posts/actions')
  const r = publish ? await publishNowAction(postId, chosen.revision) : await approveAction(postId, chosen.revision)
  revalidateAll()
  const note = chosen.removed ? ` 같은 주제의 다른 스타일 ${chosen.removed}개는 지웠습니다.` : ''
  return { ...r, message: `${r.message}${r.ok ? note : ''}` }
}

/** 스타일 하나 삭제 — 사진을 가진 글이면 남은 스타일로 사진을 옮긴다. */
export async function deleteVariantAction(postId: number, reason: string | undefined): Promise<ActionResult> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { deleteVariant } = await import('@/lib/services/post-candidates')
  const r = deleteVariant(postId, reason ?? null)
  if (r.ruleId !== undefined && !r.merged && isClaudeConfigured()) {
    const [{ inBackground }, { mergeSameMeaning }] = await Promise.all([import('@/lib/services/background-work'), import('@/lib/services/deletion-rules')])
    inBackground(() => mergeSameMeaning(r.ruleId!))
  }
  revalidateAll()
  return { ok: r.ok, message: r.message }
}

/** 주제 하나(스타일 5개)를 한 번에 삭제. 사유를 적으면 '쓰지 말 것' 에 한 번만 넣는다. */
export async function discardTopicAction(topicGroup: number, reason: string | undefined): Promise<ActionResult> {
  if (!Number.isSafeInteger(topicGroup) || topicGroup <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { discardTopic } = await import('@/lib/services/post-candidates')
  const r = discardTopic(topicGroup, reason ?? null)
  if (r.ruleId !== undefined && !r.merged && isClaudeConfigured()) {
    const [{ inBackground }, { mergeSameMeaning }] = await Promise.all([import('@/lib/services/background-work'), import('@/lib/services/deletion-rules')])
    inBackground(() => mergeSameMeaning(r.ruleId!))
  }
  revalidateAll()
  return { ok: r.ok, message: r.message }
}

/** 후보 묶음 전체 삭제. 사유를 적으면 '쓰지 말 것' 에 한 번만 넣는다. */
export async function discardBatchAction(batchId: number, reason: string | undefined): Promise<ActionResult> {
  if (!Number.isSafeInteger(batchId) || batchId <= 0) return { ok: false, message: '화면을 새로고침하고 다시 시도하세요.' }
  const { discardBatch } = await import('@/lib/services/post-candidates')
  const r = discardBatch(batchId, reason ?? null)
  if (r.ruleId !== undefined && !r.merged && isClaudeConfigured()) {
    const [{ inBackground }, { mergeSameMeaning }] = await Promise.all([import('@/lib/services/background-work'), import('@/lib/services/deletion-rules')])
    inBackground(() => mergeSameMeaning(r.ruleId!))
  }
  revalidateAll()
  return { ok: r.ok, message: r.message }
}
