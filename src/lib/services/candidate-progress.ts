import { getDb } from '@/lib/db'
import { SQL_NOW } from '@/lib/time'

export type CandidateStage = 'queued' | 'media' | 'planning' | 'editing' | 'writing' | 'completed' | 'cancelled' | 'failed'
export class CandidateCancelledError extends Error {
  constructor() { super('아직 시작하지 않은 생성을 취소했습니다.'); this.name = 'CandidateCancelledError' }
}

export function assertCandidateActive(id: number): void {
  const row = getDb().prepare('SELECT cancel_requested_at,finished_at FROM candidate_batches WHERE id=?').get(id) as
    { cancel_requested_at: string | null; finished_at: string | null } | undefined
  if (!row || row.cancel_requested_at || row.finished_at) throw new CandidateCancelledError()
}

export function setCandidateStage(id: number, stage: CandidateStage): void {
  assertCandidateActive(id)
  getDb().prepare(`UPDATE candidate_batches SET stage=?,stage_started_at=${SQL_NOW} WHERE id=?`).run(stage, id)
}

export function cancelCandidateBatch(id: number): { ok: boolean; message: string } {
  const changed = getDb().prepare(`UPDATE candidate_batches SET cancel_requested_at=COALESCE(cancel_requested_at,${SQL_NOW})
    WHERE id=? AND finished_at IS NULL`).run(id)
  return changed.changes ? { ok: true, message: '미시작 생성을 취소했습니다. 이미 진행 중인 응답과 주제는 마저 처리하고 결과를 보존합니다.' }
    : { ok: false, message: '이미 끝난 묶음이거나 찾을 수 없습니다. 목록을 확인하세요.' }
}
