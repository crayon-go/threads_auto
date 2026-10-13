'use server'

import { revalidatePath } from 'next/cache'
import { deleteFeedback, updateFeedback } from '@/lib/services/post-feedback'
import type { FeedbackKind } from '@/lib/feedback'

function refresh() {
  revalidatePath('/queue/feedback')
  revalidatePath('/queue/history')
  revalidatePath('/queue')
  revalidatePath('/posts')
}

export async function updateFeedbackAction(id: number, revision: number, kind: FeedbackKind, note: string) {
  const result = updateFeedback(id, revision, kind, note)
  refresh()
  return result
}

export async function deleteFeedbackAction(id: number, revision: number) {
  const result = deleteFeedback(id, revision)
  refresh()
  return result
}
