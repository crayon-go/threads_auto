import { getDb } from '@/lib/db'
import { personaSince } from '@/lib/services/persona'
import { sqlTime } from '@/lib/time'

/** One representative per topic: five writing styles are not five different ideas. */
export function recentPostTopics(limit = 30, excludePostId = -1): { text: string; point: string | null }[] {
  return getDb().prepare(`WITH ranked AS (
    SELECT text,point,COALESCE(${sqlTime('published_at')},${sqlTime('created_at')}) AS activity,id,
      ROW_NUMBER() OVER (PARTITION BY COALESCE(topic_group,id) ORDER BY id) AS member
    FROM posts WHERE type='post' AND kind IS NULL AND text<>'' AND status<>'rejected' AND generated_by IS NOT 'mock'
      AND julianday(created_at) >= julianday(@since)
      AND COALESCE(topic_group,id) <> COALESCE((SELECT COALESCE(topic_group,id) FROM posts WHERE id=@exclude),@exclude)
  ) SELECT text,point FROM ranked WHERE member=1 ORDER BY activity DESC,id DESC LIMIT @limit`)
    .all({ limit, exclude: excludePostId, since: personaSince() }) as { text: string; point: string | null }[]
}

/** 이미 쓴 장면으로 보는 기간과 개수 — 글이 뜸해도 최근 것 몇 개는 본다 */
const SCENE_DAYS = 14
const SCENE_MIN = 20
const SCENE_MAX = 60

function sceneText(text: string): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()]
  return chars.length <= 190 ? chars.join('') : `${chars.slice(0, 145).join('')} … ${chars.slice(-40).join('')}`
}

/**
 * 최근 2주 동안 쓴 장면 — 일상글과 쿠팡글을 함께 본다 (2026-12-30).
 * 일상글은 일상글만, 쿠팡글은 쿠팡글의 첫 줄·끝 줄만 보고 써서 '맥주 캔 소리에 딸이 깰까 봐 화장실에서 땄다' 가
 * 두 종류를 오가며 네 번, '밥만 차리면 딸이 깬다' 가 네 번 나왔다.
 */
export function recentScenes(excludePostId = -1, opts: { kind?: 'coupang'; now?: Date } = {}): string[] {
  const rows = getDb().prepare(`WITH ranked AS (
    SELECT text,julianday(COALESCE(${sqlTime('published_at')},${sqlTime('created_at')})) AS activity,id,
      ROW_NUMBER() OVER (PARTITION BY COALESCE(topic_group,id) ORDER BY id) AS member
    FROM posts WHERE type='post' AND text<>'' AND status<>'rejected' AND generated_by IS NOT 'mock'
      AND (@kind IS NULL OR kind=@kind) AND julianday(created_at) >= julianday(@since)
      AND COALESCE(topic_group,id) <> COALESCE((SELECT COALESCE(topic_group,id) FROM posts WHERE id=@exclude),@exclude)
  ) SELECT text, activity >= julianday(@now) - ${SCENE_DAYS} AS fresh FROM ranked WHERE member=1
    ORDER BY activity DESC,id DESC LIMIT ${SCENE_MAX}`)
    .all({ exclude: excludePostId, since: personaSince(), kind: opts.kind ?? null, now: (opts.now ?? new Date()).toISOString() }) as { text: string; fresh: number }[]
  return rows.filter((r, i) => r.fresh || i < SCENE_MIN).map((r) => sceneText(r.text))
}

/** 글 쓰는 프롬프트에 넣는 '이미 쓴 장면' — 일상글과 쿠팡글이 같은 지시를 받는다 */
export function usedSceneLines(scenes: string[]): string[] {
  if (!scenes.length) return []
  return [
    '## 최근 2주 동안 이 계정에 올린 글 — 이미 쓴 장면 (반복 대조용이며, 실제 경험의 근거가 아니다)',
    ...scenes.map((t, i) => `${i + 1}. ${t}`),
    '',
    '위 글에 나온 **장면·사건·농담·고민을 다시 쓰지 않는다**. 상품이나 물건, 시간대, 말투만 바꾼 것도 반복이다 ' +
      '(예: 캔 따는 소리에 아기가 깰까 봐 숨어서 땄다, 밥만 차리면 아기가 깨서 부부가 급하게 먹었다 — 위에 비슷한 글이 있으면 안주나 음식이 달라도 쓰지 않는다). ' +
      '글을 쓰기 전에 떠올린 장면이 위에 있는지 먼저 대조하고, 있으면 전혀 다른 장면으로 바꾼다. 눈에 띄는 표현(예: "거의 마시듯이 먹더라고요")도 그대로 가져오지 않는다.',
  ]
}
