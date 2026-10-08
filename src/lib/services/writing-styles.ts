/**
 * 스타일 사전과 선택 기록.
 *
 * 같은 주제를 스타일만 바꿔 쓸 때 모델이 이 사전에서 고르거나 새 스타일을 만든다 (새 것은 source='ai' 로 쌓인다).
 * 사람이 고른 스타일은 style_choices 에 남는다 — 어떤 결·사진·주제에서 어떤 스타일을 고르는지 나중에 본다.
 */
import { getDb } from '@/lib/db'
import type { StyleOption } from '@/lib/services/content-generator'

export type WritingStyle = { id: number; name: string; description: string; source: string }

export function listStyles(): WritingStyle[] {
  return getDb().prepare('SELECT id, name, description, source FROM writing_styles ORDER BY id').all() as WritingStyle[]
}

const key = (name: string) => name.normalize('NFKC').replace(/\s+/g, '').toLowerCase()

/** 이름이 같으면 그 스타일, 없으면 새로 더한다 (AI 가 만든 스타일). */
export function upsertStyle(name: string, description: string): number {
  const db = getDb()
  const all = db.prepare('SELECT id, name FROM writing_styles').all() as { id: number; name: string }[]
  const hit = all.find((s) => key(s.name) === key(name))
  if (hit) return hit.id
  return Number(db.prepare("INSERT INTO writing_styles(name, description, source) VALUES (?, ?, 'ai')").run(name.trim().slice(0, 30), description.trim().slice(0, 200)).lastInsertRowid)
}

/**
 * 모델에게 보여 줄 사전. 매번 순서를 섞고 일부만 보여 준다 — 늘 같은 목록 앞쪽만 고르지 않게.
 * 사람이 자주 고른 스타일은 빠지지 않도록 앞에 섞어 둔다.
 */
export function styleCatalog(limit = 16, random = Math.random): StyleOption[] {
  const rows = getDb().prepare(`SELECT s.name, s.description,
      (SELECT COUNT(*) FROM style_choices c WHERE c.style_id=s.id AND c.outcome='chosen') AS chosen
    FROM writing_styles s`).all() as { name: string; description: string; chosen: number }[]
  const liked = rows.filter((r) => r.chosen > 0).sort((a, b) => b.chosen - a.chosen).slice(0, 4)
  const rest = rows.filter((r) => !liked.includes(r)).map((r) => [random(), r] as const).sort((a, b) => a[0] - b[0]).map(([, r]) => r)
  return [...liked, ...rest].slice(0, limit).map((s) => ({ name: s.name, description: s.description }))
}

export type StyleOutcome = 'chosen' | 'not_chosen' | 'deleted'

/** 글 하나의 결과를 기록한다. 스타일이 없는 글은 남기지 않는다. */
export function recordStyleChoice(postId: number, outcome: StyleOutcome): void {
  const db = getDb()
  const p = db.prepare('SELECT id, topic_group, style_id, angle, media_type, topic_tag, point FROM posts WHERE id=?').get(postId) as
    { id: number; topic_group: number | null; style_id: number | null; angle: string | null; media_type: string; topic_tag: string | null; point: string | null } | undefined
  if (!p?.style_id) return
  db.prepare(`INSERT INTO style_choices(post_id, topic_group, style_id, outcome, angle, media_type, topic_tag, point)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(p.id, p.topic_group, p.style_id, outcome, p.angle, p.media_type, p.topic_tag, p.point)
}

export type StylePreference = { styleId: number; name: string; description: string; source: string; chosen: number; notChosen: number; deleted: number }

/** 스타일별 선택 횟수 — 많이 고른 것부터. */
export function stylePreferences(): StylePreference[] {
  return getDb().prepare(`SELECT s.id AS styleId, s.name, s.description, s.source,
      SUM(c.outcome='chosen') AS chosen, SUM(c.outcome='not_chosen') AS notChosen, SUM(c.outcome='deleted') AS deleted
    FROM writing_styles s JOIN style_choices c ON c.style_id=s.id
    GROUP BY s.id ORDER BY chosen DESC, notChosen ASC, s.name`).all() as StylePreference[]
}

/** 상황별(결·사진 유무)로 고른 스타일 — 분석 화면용. */
export function stylePreferencesBySituation(): { angle: string | null; withMedia: number; name: string; chosen: number }[] {
  return getDb().prepare(`SELECT c.angle, (c.media_type<>'TEXT') AS withMedia, s.name, COUNT(*) AS chosen
    FROM style_choices c JOIN writing_styles s ON s.id=c.style_id WHERE c.outcome='chosen'
    GROUP BY c.angle, withMedia, s.id ORDER BY c.angle, withMedia, chosen DESC`).all() as { angle: string | null; withMedia: number; name: string; chosen: number }[]
}
