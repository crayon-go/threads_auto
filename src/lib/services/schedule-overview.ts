/**
 * 스케줄링 관리 맨 위 '진행 현황' — 오늘 계획, 지금 하는 일, 다음 할 일, 오늘 한 일을 한 번에 모은다.
 * (2026-11-08 사용자: "스케줄러를 켰는데 뭐가 어떻게 진행되는지 모르겠다")
 */
import { getDb } from '@/lib/db'
import { coupangWork } from '@/lib/coupang/posts'
import { GENERATION_WINDOW } from '@/lib/scheduler/generation-window'
import { menuWorkStatus } from '@/lib/services/menu-work-status'
import type { PostRow } from '@/lib/services/queue'
import { getSettings } from '@/lib/settings'
import { parseDbTime, seoulDateKey, seoulToUtc, toIso } from '@/lib/time'

export type TimelinePost = {
  id: number
  at: string
  coupang: boolean
  status: PostRow['status']
  text: string
  title: string | null
  generating: boolean
  queued: boolean
  error: string | null
}

export type TodayReply = { id: number; at: string; author: string | null; comment: string | null; reply: string; permalink: string | null }

export type ActivityItem = { at: string; level: 'info' | 'warn' | 'error'; category: string; message: string }

export type ScheduleOverview = {
  dayKey: string
  planned: boolean
  /** 오늘 뽑은 하루 글 수 (모르면 null) */
  target: number | null
  posts: TimelinePost[]
  replies: TodayReply[]
  /** 지금 돌고 있는 일 */
  running: string[]
  waiting: { posts: number; replies: number; publishQueue: number }
  lastReplyCheck: string | null
  nextReplyCheck: string | null
  activity: ActivityItem[]
}

function todayTarget(dayKey: string): number | null {
  const settings = getSettings()
  if (settings.last_planned_date !== dayKey) return null
  if (settings.last_planned_target >= 0) return settings.last_planned_target
  // 목표를 저장하기 전에 세운 계획 — 로그에서 읽는다
  const row = getDb().prepare("SELECT message FROM activity_log WHERE category='scheduler' AND message LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`오늘(${dayKey}) 게시 계획 %`) as { message: string } | undefined
  const m = row?.message.match(/게시 계획 (\d+)개/)
  return m ? Number(m[1]) : null
}

/** 활동 로그 중 진행 현황에 보여 줄 것 — 사진 정리 같은 잔일은 빼고 글·댓글·쿠팡·스케줄러 위주, 경고는 모두 */
const ACTIVITY_SQL = `SELECT at, level, category, message FROM activity_log
  WHERE (level IN ('warn','error') AND category NOT IN ('media','azure-image'))
     OR (category IN ('scheduler','publisher','coupang','replies','metrics') AND message NOT LIKE '스케줄러 시작%')
  ORDER BY id DESC LIMIT ?`

export function scheduleOverview(now = new Date()): ScheduleOverview {
  const db = getDb()
  const settings = getSettings()
  const dayKey = seoulDateKey(now)
  const start = toIso(seoulToUtc(dayKey, 0, 0))
  const end = toIso(seoulToUtc(dayKey, 24, 0))

  const posts = (db.prepare(`SELECT p.id, p.kind, p.status, p.text, p.scheduled_at, p.published_at, p.generation_token,
      p.publish_requested_at, COALESCE(p.publish_error, p.error) AS error, c.title
    FROM posts p LEFT JOIN coupang_posts c ON c.post_id=p.id
    WHERE p.type='post' AND p.status<>'rejected'
      AND julianday(COALESCE(p.published_at, p.scheduled_at)) >= julianday(@start)
      AND julianday(COALESCE(p.published_at, p.scheduled_at)) < julianday(@end)
    ORDER BY julianday(COALESCE(p.published_at, p.scheduled_at)), p.id`).all({ start, end }) as Record<string, unknown>[])
    .map((r): TimelinePost => ({
      id: r.id as number,
      at: (r.published_at ?? r.scheduled_at) as string,
      coupang: r.kind === 'coupang',
      status: r.status as PostRow['status'],
      text: r.text as string,
      title: r.title as string | null,
      generating: r.generation_token !== null,
      queued: r.publish_requested_at !== null,
      error: r.error as string | null,
    }))

  const replies = db.prepare(`SELECT p.id, p.published_at AS at, p.text AS reply, p.permalink, i.author_username AS author, i.text AS comment
    FROM posts p LEFT JOIN incoming_replies i ON i.threads_reply_id=p.reply_to_threads_id
    WHERE p.type='reply' AND p.status='published'
      AND julianday(p.published_at) >= julianday(@start) AND julianday(p.published_at) < julianday(@end)
    ORDER BY julianday(p.published_at) DESC LIMIT 20`).all({ start, end }) as TodayReply[]

  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n
  const waiting = {
    posts: count("SELECT COUNT(*) AS n FROM posts WHERE type<>'reply' AND status='pending' AND text<>''"),
    replies: count("SELECT COUNT(*) AS n FROM posts WHERE type='reply' AND status='pending'"),
    publishQueue: count('SELECT COUNT(*) AS n FROM posts WHERE publish_requested_at IS NOT NULL'),
  }

  const running = [...new Set(Object.values(menuWorkStatus()).flatMap((v) => v.split(' · ')))]
  const coupang = coupangWork()
  if (coupang.running) running.unshift(`쿠팡 ${coupang.running}`)

  const last = parseDbTime(settings.last_reply_check_at)
  const next = last ? new Date(Math.max(last.getTime() + settings.reply_check_interval_min * 60_000, now.getTime())) : null

  return {
    dayKey,
    planned: settings.last_planned_date === dayKey,
    target: todayTarget(dayKey),
    posts,
    replies,
    running,
    waiting,
    lastReplyCheck: last ? last.toISOString() : null,
    nextReplyCheck: next ? next.toISOString() : null,
    activity: db.prepare(ACTIVITY_SQL).all(12) as ActivityItem[],
  }
}

/** 이 글이 지금 어디쯤인지 — 진행 현황의 한 줄 설명 */
export function postStage(p: TimelinePost, now = new Date()): { label: string; tone: 'done' | 'active' | 'ready' | 'wait' | 'todo' | 'bad' } {
  const at = parseDbTime(p.at)?.getTime() ?? 0
  if (p.status === 'published') return { label: '게시됨', tone: 'done' }
  if (p.status === 'publishing' || p.queued) return { label: '올리는 중', tone: 'active' }
  if (p.generating) return { label: p.coupang ? '상품 고르고 쓰는 중' : '글 쓰는 중', tone: 'active' }
  if (p.status === 'failed') return { label: '실패', tone: 'bad' }
  if (p.status === 'approved') return { label: at > now.getTime() ? '승인됨 · 예약 시각에 올라감' : '승인됨 · 곧 올라감', tone: 'ready' }
  if (p.status === 'pending') return { label: '승인 대기 — 승인해야 올라갑니다', tone: 'wait' }
  // 빈 슬롯
  const writeAt = at - GENERATION_WINDOW.leadMinutes * 60_000
  return { label: writeAt > now.getTime() ? `${GENERATION_WINDOW.leadMinutes}분 전에 ${p.coupang ? '상품을 고르고 ' : ''}글을 씁니다` : '곧 글을 씁니다', tone: 'todo' }
}
