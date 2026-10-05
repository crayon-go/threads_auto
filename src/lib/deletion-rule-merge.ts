/**
 * '쓰지 말 것' 목록에 사유 하나를 넣는다 — 같은 사유가 이미 있으면 새 줄을 만들지 않고 횟수만 올린다.
 *
 * 사유마다 줄을 쌓으면 같은 말로 1,000개를 지웠을 때 1,000줄을 저장하고 프롬프트로 불러온다 (사용자 지적).
 * 여기서는 글자만 보고 합친다 (띄어쓰기·문장부호를 빼고 같거나, 한쪽이 다른 쪽을 품거나, 글자 조각이 거의 같으면).
 * 말만 다르고 뜻이 같은 것은 deletion-rules 서비스가 뒤에서 AI 로 한 번 더 합친다.
 *
 * DB 를 인자로 받는다 — 마이그레이션(getDb 이전)에서도 쓴다.
 */
import type Database from 'better-sqlite3'

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function grams(s: string): Set<string> {
  return new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)))
}

/** 글자만 보고 같은 사유인지. */
export function sameRule(a: string, b: string): boolean {
  const x = normalize(a)
  const y = normalize(b)
  if (!x || !y) return false
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  if (short.length >= 6 && long.includes(short)) return true
  const gx = grams(x)
  const gy = grams(y)
  const common = [...gx].filter((g) => gy.has(g)).length
  return gx.size + gy.size > 0 && (2 * common) / (gx.size + gy.size) >= 0.8
}

const exampleOf = (text: string | null | undefined) => {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  return t ? [...t].slice(0, 80).join('') : null
}

/** 합쳤으면 그 줄의 id 와 merged=true, 새로 넣었으면 merged=false. */
export function mergeDeletionRule(db: Database.Database, reason: string, text?: string | null): { id: number; merged: boolean } {
  const rule = reason.trim().slice(0, 300)
  const rows = db.prepare('SELECT id, rule FROM deletion_rules').all() as { id: number; rule: string }[]
  const hit = rows.find((r) => sameRule(r.rule, rule))
  if (hit) {
    db.prepare(`UPDATE deletion_rules SET count=count+1, example=COALESCE(example, ?),
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`).run(exampleOf(text), hit.id)
    return { id: hit.id, merged: true }
  }
  const id = Number(db.prepare('INSERT INTO deletion_rules(rule, example) VALUES (?, ?)').run(rule, exampleOf(text)).lastInsertRowid)
  return { id, merged: false }
}
