/** Lightweight runtime counters shared by action and status route bundles. */
export type WorkKind = 'scan' | 'comments' | 'metrics'
declare global {
  var __threadsAutoMenuWork: Partial<Record<WorkKind, number>> | undefined
}

export function runtimeWork() {
  return globalThis.__threadsAutoMenuWork ??= {}
}

export async function trackMenuWork<T>(kind: WorkKind, work: () => Promise<T>): Promise<T> {
  const state = runtimeWork()
  state[kind] = (state[kind] ?? 0) + 1
  try { return await work() }
  finally { state[kind] = Math.max(0, (state[kind] ?? 1) - 1) }
}
