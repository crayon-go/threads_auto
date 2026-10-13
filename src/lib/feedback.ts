/** Browser-safe names shared by feedback entry and management screens. */
export const FEEDBACK_LABELS = {
  topic_like: '소재는 좋아요', expression_awkward: '표현이 어색해요', expression_cliche: '표현이 뻔해요', expression_forced: '억지스러워요',
} as const
export type FeedbackKind = keyof typeof FEEDBACK_LABELS
