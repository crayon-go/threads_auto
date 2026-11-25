/**
 * 우선 사진을 앞으로 (2026-11-25 사용자: "이게 먼저 올라갔으면 좋겠다 싶은 걸 고르면 그중에서 먼저").
 * 우선 사진끼리는 먼저 누른 것부터, 나머지는 받은 순서 그대로. 우선 사진이 없으면 순서가 그대로다.
 * 변형본이 아직 없는 우선 사진도 일반 사진보다 앞이다 — 쓰려는 순간 변형을 대기열에 넣고 다음 회차에 그 사진으로 쓴다.
 */
export function priorityFirst<T extends { priority_at?: string | null }>(assets: T[]): T[] {
  const time = (a: T) => Date.parse(a.priority_at ?? '') || 0
  const picked = assets.filter((a) => a.priority_at).sort((x, y) => time(x) - time(y))
  return [...picked, ...assets.filter((a) => !a.priority_at)]
}
