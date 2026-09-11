/**
 * 미디어 자산 관리: inbox 스캔 → 대장 등록 → 변형 사전 생성 → 게시물에 배정 → used 이동.
 *
 * 왜 "사전 생성" 인가 (실측 근거)
 *   gpt-image-2 편집 1장에 **약 114초, 약 $0.26** 이 든다 (실제 엔드포인트로 측정).
 *   그래서 변형을 게시 시점에 호출하면 안 된다:
 *   - Server Action 은 응답 타임아웃에 걸린다.
 *   - publisher 는 컨테이너 대기 30초 + 폴링 5분의 예산이 이미 잡혀 있어, 여기에 2분을
 *     더하면 잡 주기(2분)를 넘겨 겹침 방지 락이 계속 물린다.
 *   따라서 변형은 대기열(variation-queue, 잡이 30분마다 1장 넣는다)이 미리 돌려 `media/generated/` 에 캐시하고,
 *   게시 시점에는 이미 만들어진 파일을 쓴다. 변형이 아직 없으면 원본으로 게시한다 —
 *   글이 변형을 기다리다 못 올라가는 것보다, 원본으로라도 올라가는 게 낫다.
 *
 * 자산 상태 흐름
 *   inbox → (게시물에 배정) reserved → (게시 성공) used → media/used 로 파일 이동
 *   파일이 사라졌으면 missing. 사용자가 Finder 로 파일을 지울 수 있기 때문이다.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import {
  ContentFilterError,
  editImage,
  isAbortError,
  isAzureImageConfigured,
} from '@/lib/clients/azure-image'
import { getDb } from '@/lib/db'
import {
  checkImage,
  prepareForImageEdit,
  prepareImage,
  readImageInfo,
} from '@/lib/media/image-prep'
import {
  GENERATED_DIR,
  INBOX_DIR,
  INBOX_PERSON_DIR,
  TRASH_DIR,
  USED_DIR,
  ensureMediaDirs,
  isInsideMedia,
  relativeToProject,
  safeFilename,
  uniquePath,
} from '@/lib/media/paths'
import { detectKind, validateSize, type MediaKind } from '@/lib/media/spec'
import { USABLE_SCREEN_SQL, type ScreenState } from '@/lib/services/media-screener'
import { getSettings } from '@/lib/settings'
import { SQL_NOW } from '@/lib/time'

export type AssetStatus = 'inbox' | 'reserved' | 'used' | 'missing' | 'rejected'

/** 인물 유무. null 은 미분류 — 폴더 구분 전에 등록됐거나 studio 에서 보낸 것. */
export type AssetSubject = 'person' | 'scene' | null

export type MediaAssetRow = {
  id: number
  filename: string
  path: string
  kind: MediaKind
  bytes: number | null
  status: AssetStatus
  /** rejected 이유 등, 사람에게 보여 줄 메모 */
  note: string | null
  used_by_post_id: number | null
  /** gpt-image-2 변형 실패 횟수. 한도를 넘으면 변형을 포기하고 원본을 쓴다 */
  variation_attempts: number
  /** 게시 전 사진 검사 결과. passed/skipped 만 배정 대상이다 (media-screener) */
  screen_state: ScreenState
  /** 격리 사유 — 사람이 읽는 한 줄 */
  screen_reason: string | null
  /** 걸린 항목 키 JSON 배열. 화면에서 라벨로 바꿔 보여 준다 */
  screen_flags: string | null
  screened_at: string | null
  /** 인물 유무. 넣은 폴더(inbox/inbox_person)가 정하고, 화면에서 고칠 수 있다 */
  subject: AssetSubject
  /** 세부 카테고리 키 (lib/media/categories.ts). 사진 검사 때 AI 가 매긴다 */
  category: string | null
  created_at: string
  used_at: string | null
}

/* ── 조회 ─────────────────────────────────────────────────── */

export function listAssets(status?: AssetStatus[]): MediaAssetRow[] {
  const db = getDb()
  if (status?.length) {
    const marks = status.map(() => '?').join(',')
    return db
      .prepare(`SELECT * FROM media_assets WHERE status IN (${marks}) ORDER BY id DESC`)
      .all(...status) as MediaAssetRow[]
  }
  return db.prepare('SELECT * FROM media_assets ORDER BY id DESC').all() as MediaAssetRow[]
}

/**
 * 게시에 실제로 쓸 수 있는 자산 (검사 통과 + 미배정).
 *
 * "inbox 에 몇 장 있나" 를 세면 안 된다 — 검사 대기 중인 사진과 격리된 사진까지 세서
 * 화면에는 재고가 있는 것처럼 보이는데 배정은 텍스트 전용으로 떨어진다.
 */
export function listUsableAssets(kind?: MediaKind): MediaAssetRow[] {
  const db = getDb()
  const where = `status='inbox' AND ${USABLE_SCREEN_SQL}${kind ? ' AND kind=?' : ''}`
  const sql = `SELECT * FROM media_assets WHERE ${where} ORDER BY id`
  return (kind ? db.prepare(sql).all(kind) : db.prepare(sql).all()) as MediaAssetRow[]
}

export function countAssets(): Record<AssetStatus, number> {
  const rows = getDb()
    .prepare('SELECT status, COUNT(*) AS c FROM media_assets GROUP BY status')
    .all() as { status: AssetStatus; c: number }[]
  const out: Record<AssetStatus, number> = {
    inbox: 0,
    reserved: 0,
    used: 0,
    missing: 0,
    rejected: 0,
  }
  for (const r of rows) out[r.status] = r.c
  return out
}

/**
 * 게시에 쓸 수 없는 사진을 걸러낸다.
 *
 * 왜 등록 시점에 하는가: 종횡비 10:1 초과는 sharp 리사이즈로 고칠 수 없다. 이걸 inbox 로
 * 두면 게시 슬롯에 배정된 뒤 publisher 의 검증에서 실패하고, 재시도 3회를 태운 다음
 * 사람이 원인을 찾아야 한다. 넣는 순간 이유를 말해 주는 편이 낫다.
 *
 * @returns 문제가 없으면 null, 있으면 사람이 읽을 이유
 */
async function imageRejectReason(filePath: string): Promise<string | null> {
  try {
    return checkImage(await readImageInfo(filePath))
  } catch (e) {
    return e instanceof Error ? e.message : '이미지를 읽을 수 없습니다.'
  }
}

/** 변형 결과 경로. 파일이 없으면 null. */
export async function variationPath(assetPath: string): Promise<string | null> {
  const base = path.basename(assetPath, path.extname(assetPath))
  const candidate = path.join(GENERATED_DIR, `${base}-gen.png`)
  try {
    await fs.access(candidate)
    return candidate
  } catch {
    return null
  }
}

/* ── 스캔 ─────────────────────────────────────────────────── */

export type ScanResult = {
  added: number
  missing: number
  /** 지원하지 않는 확장자 등, 대장에 넣지도 않은 파일 */
  skipped: string[]
  /** 등록은 했지만 게시할 수 없는 파일 (종횡비 초과 등) */
  rejected: { filename: string; reason: string }[]
}

/**
 * media/inbox(인물 없음)와 media/inbox_person(인물)을 스캔해 신규 파일을 대장에
 * 등록한다. 10분마다 잡으로 돈다. 사용자가 Finder 로 파일을 넣어도 UI 에 나타나게
 * 하는 것이 목적이고, 어느 폴더에서 발견됐는지가 subject(인물 유무)가 된다.
 */
export async function scanInbox(): Promise<ScanResult> {
  await ensureMediaDirs()
  const result: ScanResult = { added: 0, missing: 0, skipped: [], rejected: [] }

  const db = getDb()
  const insert = db.prepare(
    `INSERT INTO media_assets (filename, path, kind, bytes, status, note, subject, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ${SQL_NOW})
     ON CONFLICT(path) DO NOTHING`,
  )

  const scanDir = async (dir: string, subject: Exclude<AssetSubject, null>) => {
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch (e) {
      logError('media', `${relativeToProject(dir)} 를 읽을 수 없습니다`, { error: e })
      return
    }

    for (const name of entries) {
      if (name.startsWith('.')) continue // .DS_Store 등
      const kind = detectKind(name)
      if (!kind) {
        result.skipped.push(name)
        continue
      }
      const abs = path.join(dir, name)
      const stat = await fs.stat(abs).catch(() => null)
      if (!stat?.isFile()) continue

      const tooBig = validateSize(kind, stat.size)
      // 게시 불가 사유는 대장에 남긴다 — 사용자가 "왜 이 사진은 안 올라가지" 를 알 수 있게
      const reason = tooBig ?? (kind === 'image' ? await imageRejectReason(abs) : null)

      const res = insert.run(name, abs, kind, stat.size, reason ? 'rejected' : 'inbox', reason, subject)
      if (res.changes > 0) {
        result.added++
        if (reason) result.rejected.push({ filename: name, reason })
      }
    }
  }

  await scanDir(INBOX_DIR, 'scene')
  await scanDir(INBOX_PERSON_DIR, 'person')

  // 대장에는 있는데 파일이 사라진 것 — 배정 시점에 터지지 않게 미리 표시한다
  const tracked = db
    .prepare("SELECT id, path FROM media_assets WHERE status IN ('inbox','reserved')")
    .all() as { id: number; path: string }[]
  const markMissing = db.prepare(
    `UPDATE media_assets SET status='missing' WHERE id=?`,
  )
  for (const row of tracked) {
    const exists = await fs
      .access(row.path)
      .then(() => true)
      .catch(() => false)
    if (!exists) {
      markMissing.run(row.id)
      result.missing++
    }
  }

  if (result.added || result.missing) {
    logInfo('media', `inbox 스캔: 신규 ${result.added}개, 사라짐 ${result.missing}개`, {
      skipped: result.skipped.length ? result.skipped : undefined,
      rejected: result.rejected.length ? result.rejected : undefined,
    })
  }
  for (const r of result.rejected) {
    logWarn('media', `${r.filename} 은 게시할 수 없습니다: ${r.reason}`)
  }
  return result
}

/* ── 업로드 ───────────────────────────────────────────────── */

/**
 * 브라우저에서 올린 파일을 inbox 에 저장하고 대장에 등록한다.
 * @param subject 인물 유무. 'person' 이면 inbox_person 에 저장된다.
 *   null(기본)은 미분류 — studio 처럼 인물 여부를 모르는 채 보내는 경로다.
 * @returns 저장된 자산 또는 거절 이유
 */
export async function saveUpload(
  originalName: string,
  bytes: Buffer,
  subject: AssetSubject = null,
): Promise<{ ok: true; asset: MediaAssetRow } | { ok: false; error: string }> {
  const kind = detectKind(originalName)
  if (!kind) {
    return { ok: false, error: `${originalName}: JPG/PNG/MP4/MOV 만 올릴 수 있습니다.` }
  }
  const tooBig = validateSize(kind, bytes.byteLength)
  if (tooBig) return { ok: false, error: `${originalName}: ${tooBig}` }

  await ensureMediaDirs()
  const dir = subject === 'person' ? INBOX_PERSON_DIR : INBOX_DIR
  const dest = await uniquePath(dir, safeFilename(originalName))
  await fs.writeFile(dest, bytes)

  // 이미지는 여기서 한 번 열어 본다. 게시 직전이 아니라 지금 알려 주기 위해서다.
  // 업로드는 사람이 결과를 기다리는 경로라, 못 쓰는 파일은 저장하지 않고 되돌린다.
  if (kind === 'image') {
    const reason = await imageRejectReason(dest)
    if (reason) {
      await fs.unlink(dest).catch(() => {})
      return { ok: false, error: `${originalName}: ${reason}` }
    }
  }

  const res = getDb()
    .prepare(
      `INSERT INTO media_assets (filename, path, kind, bytes, status, subject, created_at)
       VALUES (?, ?, ?, ?, 'inbox', ?, ${SQL_NOW})`,
    )
    .run(path.basename(dest), dest, kind, bytes.byteLength, subject)

  logInfo('media', `업로드 완료 ${path.basename(dest)}`, { bytes: bytes.byteLength })
  const asset = getDb()
    .prepare('SELECT * FROM media_assets WHERE id = ?')
    .get(res.lastInsertRowid) as MediaAssetRow
  return { ok: true, asset }
}

/**
 * rejected 자산을 다시 검사한다. 사용자가 사진을 잘라서 덮어쓴 뒤 누르는 버튼이다.
 * 통과하면 inbox 로 돌려 게시 대상에 다시 들어가게 한다.
 */
export async function recheck(assetId: number): Promise<{ ok: boolean; message: string }> {
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id = ?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }

  const exists = await fs
    .access(asset.path)
    .then(() => true)
    .catch(() => false)
  if (!exists) {
    db.prepare("UPDATE media_assets SET status='missing' WHERE id=?").run(assetId)
    return { ok: false, message: '파일이 없습니다.' }
  }

  const stat = await fs.stat(asset.path)
  const reason =
    validateSize(asset.kind, stat.size) ??
    (asset.kind === 'image' ? await imageRejectReason(asset.path) : null)

  db.prepare('UPDATE media_assets SET status=?, note=?, bytes=? WHERE id=?').run(
    reason ? 'rejected' : 'inbox',
    reason,
    stat.size,
    assetId,
  )
  return reason
    ? { ok: false, message: `여전히 게시할 수 없습니다: ${reason}` }
    : { ok: true, message: '다시 검사했습니다. 이제 게시할 수 있습니다.' }
}

/* ── 분류 · 삭제 ──────────────────────────────────────────── */

/**
 * 인물 유무를 사람이 직접 지정한다.
 *
 * 폴더 규칙(inbox=scene, inbox_person=person)이 닿지 않는 자산을 위한 경로다 —
 * 분류 기능이 생기기 전에 등록된 것, studio 에서 보낸 것. 파일은 옮기지 않는다.
 * 분류는 DB 가 기억하고, 폴더는 "넣을 때" 의 입구일 뿐이다.
 */
export function setSubject(
  assetId: number,
  subject: Exclude<AssetSubject, null>,
): { ok: boolean; message: string } {
  const res = getDb()
    .prepare('UPDATE media_assets SET subject=? WHERE id=?')
    .run(subject, assetId)
  if (res.changes === 0) return { ok: false, message: '자산을 찾을 수 없습니다.' }
  return { ok: true, message: subject === 'person' ? '인물 사진으로 분류했습니다.' : '인물 없는 사진으로 분류했습니다.' }
}

/**
 * 자산을 대장에서 지우고 원본을 media/trash 로 옮긴다.
 *
 * unlink 하지 않는 이유: 사용자의 원본 사진을 앱이 영구 삭제하면 잘못 눌렀을 때
 * 되돌릴 길이 없다. trash 는 사람이 Finder 로 비우는 완충 지대다.
 *
 * 변형본도 같이 옮긴다 — 남겨 두면 media/generated 에 주인 없는 파일이 쌓이고,
 * 같은 이름의 사진을 다시 넣으면 옛 변형본이 그 사진의 변형으로 오인된다.
 *
 * 게시가 끝난(used) 자산도 지울 수 있다. 그 게시물의 post_media 경로를 trash 의
 * 새 위치로 따라 고쳐, 게시물 화면의 미리보기가 깨지지 않게 한다.
 *
 * 아직 게시되지 않은(reserved) 자산도 지운다. 격리된 사진이 하필 승인 대기 글에
 * 붙어 있는 경우가 잦은데, "게시물을 먼저 정리하세요" 로 막으면 정작 지워야 할
 * 사진만 못 지운다. 대신 그 글에서 첨부를 떼어내고 어느 글이 비었는지 알려 준다 —
 * 첨부 없이 승인하면 게시가 실패하므로 사람이 다시 생성하거나 반려해야 한다.
 */
export async function trashAsset(assetId: number): Promise<{ ok: boolean; message: string }> {
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as
    | MediaAssetRow
    | undefined
  if (!asset) return { ok: false, message: '자산을 찾을 수 없습니다.' }

  // 아직 안 올라간 글에 붙어 있으면 그 글에서 떼어낸다 (게시된 글은 기록이라 경로만 고친다)
  const detach = asset.status === 'reserved'
  const affected = detach
    ? (db
        .prepare('SELECT DISTINCT post_id FROM post_media WHERE local_path=?')
        .all(asset.path) as { post_id: number }[]).map((r) => r.post_id)
    : []

  await ensureMediaDirs()

  // 파일이 이미 없으면(missing) 대장만 정리한다
  const moveToTrash = async (from: string): Promise<string | null> => {
    if (!isInsideMedia(from)) {
      logWarn('media', `media/ 밖의 경로라 옮기지 않습니다: ${from}`)
      return null
    }
    const exists = await fs
      .access(from)
      .then(() => true)
      .catch(() => false)
    if (!exists) return null
    const dest = await uniquePath(TRASH_DIR, path.basename(from))
    await fs.rename(from, dest)
    return dest
  }

  let movedOriginal: string | null = null
  let movedVariation: string | null = null
  const gen = asset.kind === 'image' ? await variationPath(asset.path) : null
  try {
    movedOriginal = await moveToTrash(asset.path)
    if (gen) movedVariation = await moveToTrash(gen)
  } catch (e) {
    logError('media', `${asset.filename} 을 trash 로 옮기지 못했습니다`, { error: e })
    return { ok: false, message: '파일을 옮기지 못해 삭제를 중단했습니다. 로그를 확인하세요.' }
  }

  db.transaction(() => {
    if (detach) {
      db.prepare('DELETE FROM post_media WHERE local_path=?').run(asset.path)
    } else {
      // 게시물 미리보기가 옮긴 파일을 계속 찾을 수 있게 경로를 따라 고친다
      if (movedOriginal) {
        db.prepare('UPDATE post_media SET local_path=? WHERE local_path=?').run(movedOriginal, asset.path)
      }
      if (gen && movedVariation) {
        db.prepare('UPDATE post_media SET generated_path=? WHERE generated_path=?').run(movedVariation, gen)
      }
    }
    db.prepare('DELETE FROM media_assets WHERE id=?').run(assetId)
  })()

  logInfo('media', `삭제: ${asset.filename} → media/trash`, {
    original: movedOriginal ? relativeToProject(movedOriginal) : '파일 없음',
    variation: movedVariation ? relativeToProject(movedVariation) : undefined,
    detachedFrom: affected.length ? affected.join(', ') : undefined,
  })
  const detached = affected.length
    ? ` 게시물 #${affected.join(', #')} 에서 첨부를 떼어냈습니다 — 큐에서 다시 생성하거나 반려하세요.`
    : ''
  return {
    ok: true,
    message:
      (movedOriginal
        ? '삭제했습니다. 원본은 media/trash 로 옮겼습니다.'
        : '대장에서 지웠습니다. 파일은 이미 없었습니다.') + detached,
  }
}

/* ── 변형 사전 생성 ────────────────────────────────────────── */

export type VariationOutcome =
  | { status: 'created'; path: string }
  | { status: 'cached'; path: string }
  | { status: 'skipped'; reason: string }
  | { status: 'filtered'; reason: string }
  | { status: 'failed'; reason: string }
  /** 사용자가 취소했거나 사진을 지웠다. 실패 횟수에 세지 않는다 */
  | { status: 'cancelled' }

/**
 * 변형 재시도 한도.
 *
 * 변형 잡은 30분마다 돌고 1장에 ~114초·~$0.26 이다. 콘텐츠 필터에 걸리는 사진처럼
 * **다시 시도해도 결과가 같은** 경우를 세지 않으면 하루 48회 × $0.26 ≈ $12.5 가 한 장
 * 때문에 새어 나간다. 일시적 오류(429·네트워크)를 위해 2회까지는 봐 준다.
 */
export const MAX_VARIATION_ATTEMPTS = 2

/**
 * 이미지 자산 1개의 변형본을 만든다. 이미 있으면 그대로 쓴다.
 *
 * **약 114초가 걸린다.** 요청/응답 안에서는 부르지 않는다 — 변형 대기열
 * (variation-queue)만 이 함수를 부르고, 화면과 잡은 대기열에 넣기만 한다.
 */
export async function ensureVariation(
  asset: MediaAssetRow,
  opts: {
    /** 사람이 직접 누른 경우. 실패 한도를 무시하고 다시 시도한다 (프롬프트를 고친 뒤 등). */
    force?: boolean
    /** 취소 신호. 끊기면 'cancelled' 를 돌려주고 실패로 세지 않는다 */
    signal?: AbortSignal
  } = {},
): Promise<VariationOutcome> {
  if (asset.kind !== 'image') return { status: 'skipped', reason: '비디오는 변형하지 않습니다.' }
  if (opts.signal?.aborted) return { status: 'cancelled' }

  const settings = getSettings()
  if (!settings.image_variation_enabled) {
    return { status: 'skipped', reason: '설정에서 이미지 변형이 꺼져 있습니다.' }
  }
  if (!isAzureImageConfigured()) {
    return { status: 'skipped', reason: 'Azure OpenAI 설정이 비어 있습니다.' }
  }

  const existing = await variationPath(asset.path)
  if (existing) return { status: 'cached', path: existing }

  // 이미 여러 번 실패한 사진은 다시 시도하지 않는다 — 예산이 조용히 새는 경로다
  if (!opts.force && asset.variation_attempts >= MAX_VARIATION_ATTEMPTS) {
    return {
      status: 'skipped',
      reason: `변형을 ${asset.variation_attempts}회 실패해 원본을 사용합니다.`,
    }
  }

  await ensureMediaDirs()
  try {
    // 입력을 먼저 줄인다 — 큰 원본을 그대로 보내면 시간과 비용만 늘어난다
    const prepped = await prepareForImageEdit(asset.path, GENERATED_DIR)
    const { path: outPath } = await editImage({
      imagePath: prepped.path,
      prompt: settings.image_variation_prompt,
      outDir: GENERATED_DIR,
      signal: opts.signal,
      // 결과 이름은 **원본** 기준으로 짓는다. 큰 원본은 prepped.path 가 `<이름>-fit.jpg` 라서,
      // 입력 이름을 따르면 `<이름>-fit-gen.png` 가 되고 variationPath(`<이름>-gen.png`)가
      // 영영 못 찾는다 — 실제로 한 장이 두 번 만들어지고도 '변형 만들기' 로 남아 있었다.
      outBasename: path.basename(asset.path, path.extname(asset.path)),
    })

    // 임시로 만든 축소본은 지운다 (원본은 절대 건드리지 않는다)
    if (prepped.created && prepped.path !== outPath) {
      await fs.unlink(prepped.path).catch(() => {})
    }

    // gpt-image-2 는 요청하지 않은 해상도로 돌려준다 (실측: 768 입력 → 1254 출력).
    // Threads 는 폭 1440px 상한이라 여기서 반드시 맞춰야 한다.
    const fitted = await prepareImage(outPath, GENERATED_DIR)
    if (fitted.path !== outPath) {
      // 스펙에 맞춘 파일이 최종본이 되도록 원래 이름으로 옮긴다
      await fs.rename(fitted.path, outPath).catch(async () => {
        await fs.copyFile(fitted.path, outPath)
        await fs.unlink(fitted.path).catch(() => {})
      })
    }

    // 성공했으면 실패 이력을 지운다 (프롬프트를 고쳐 통과한 경우 등)
    if (asset.variation_attempts > 0) {
      getDb()
        .prepare('UPDATE media_assets SET variation_attempts=0, note=NULL WHERE id=?')
        .run(asset.id)
    }
    return { status: 'created', path: outPath }
  } catch (e) {
    if (isAbortError(e) || opts.signal?.aborted) {
      // 취소는 사진의 문제가 아니다 — 실패 횟수를 올리면 다음 자동 변형이 이 사진을 건너뛴다
      return { status: 'cancelled' }
    }
    if (e instanceof ContentFilterError) {
      // 필터 판정은 다시 시도해도 같다 → 곧바로 한도까지 올려 재시도를 끊는다.
      // Azure 원문은 영어라 카드에 그대로 쓰지 않고 뜻을 한국어로 적는다.
      countVariationFailure(asset, MAX_VARIATION_ATTEMPTS, 'Azure 안전 필터에 막혔습니다')
      logWarn('media', `변형이 안전 필터에 막혀 원본을 사용합니다: ${asset.filename}`)
      return { status: 'filtered', reason: e.message }
    }
    const reason = e instanceof Error ? e.message : String(e)
    // 일시적 오류일 수 있으므로 1회만 올린다. force 로 한도를 넘겨 시도한 경우가 있어
    // 한도로 잘라 둔다 — 로그에 '(3/2)' 같은 읽히지 않는 숫자가 남지 않게.
    const attempts = Math.min(asset.variation_attempts + 1, MAX_VARIATION_ATTEMPTS)
    countVariationFailure(asset, attempts, reason)
    logWarn(
      'media',
      `변형 실패 (${attempts}/${MAX_VARIATION_ATTEMPTS}) — 원본으로 게시합니다: ${asset.filename}`,
      { reason },
    )
    return { status: 'failed', reason }
  }
}

/** 변형 실패를 기록한다. 이 값이 한도에 닿으면 잡이 더 이상 이 사진을 집지 않는다. */
function countVariationFailure(asset: MediaAssetRow, attempts: number, reason: string): void {
  getDb()
    .prepare('UPDATE media_assets SET variation_attempts=?, note=? WHERE id=?')
    .run(attempts, `변형 실패: ${reason}`.slice(0, 300), asset.id)
}

/* ── 게시물 배정 ──────────────────────────────────────────── */

/**
 * 게시할 미디어를 고른다. 검사를 통과한 것 중 **변형본이 이미 있는 사진을 먼저**, 그다음
 * 오래된 것부터. `reserved` 로 표시해 다른 게시물이 같은 사진을 집지 않게 한다.
 *
 * 변형본을 먼저 보는 이유: 변형은 1장에 2분·$0.26 이라 미리 만들어 둔 것이 몇 장뿐이다.
 * 그걸 두고 오래된 순서로만 집으면 변형 없는 사진 3장이 붙고, 만들어 둔 변형본은 계속
 * 놀았다 — 실제로 그렇게 됐다. 변형본 유무는 파일 존재라 DB 로는 못 걸러서 후보를
 * 넉넉히 읽어 파일을 확인한 뒤 순서를 정하고, 그 순서로 조건부 UPDATE 를 건다.
 *
 * 검사 상태를 SELECT 와 UPDATE **양쪽** 에 넣는다: 검사 잡과 배정이 같은 순간에 돌 때
 * 방금 격리된 사진을 집어가지 않도록 조건부 UPDATE 로 한 번 더 막는다.
 */
export async function reserveAssets(
  postId: number,
  count: number,
  kind: MediaKind,
): Promise<MediaAssetRow[]> {
  const db = getDb()
  // 후보를 자르지 않는다 — 변형본이 있는 사진은 최근에 넣은 것일 확률이 높아, 오래된 순으로
  // 몇십 장만 보면 놓친다 (실제로 60장 제한에 걸려 변형본 4장이 전부 밖에 있었다).
  // fs.access 수백 번은 수십 ms 다.
  const candidates = db
    .prepare(
      `SELECT * FROM media_assets
        WHERE status='inbox' AND ${USABLE_SCREEN_SQL} AND kind=?
        ORDER BY id`,
    )
    .all(kind) as MediaAssetRow[]

  let ordered = candidates
  if (kind === 'image' && candidates.length > count) {
    const withGen = await Promise.all(candidates.map((a) => variationPath(a.path)))
    const ready = candidates.filter((_, i) => withGen[i])
    const rest = candidates.filter((_, i) => !withGen[i])
    ordered = [...ready, ...rest]
  }

  return db.transaction(() => {
    const stmt = db.prepare(
      `UPDATE media_assets SET status='reserved', used_by_post_id=?
        WHERE id=? AND status='inbox' AND ${USABLE_SCREEN_SQL}`,
    )
    const claimed: MediaAssetRow[] = []
    for (const row of ordered) {
      if (claimed.length >= count) break
      if (stmt.run(postId, row.id).changes === 1) claimed.push(row)
    }
    return claimed
  })()
}

/** 배정을 되돌린다 (초안이 거절되거나 게시가 영구 실패한 경우). */
export function releaseAssets(postId: number): void {
  getDb()
    .prepare(
      `UPDATE media_assets SET status='inbox', used_by_post_id=NULL
        WHERE used_by_post_id=? AND status='reserved'`,
    )
    .run(postId)
}

/**
 * 게시물에 미디어를 붙인다. 변형본이 이미 있으면 그것을 쓰고, 없으면 원본을 쓴다.
 * 여기서 변형을 **생성하지 않는다** — 114초를 게시 경로에 들이지 않기 위한 규칙이다.
 */
export async function attachToPost(
  postId: number,
  assets: MediaAssetRow[],
  altTexts: (string | null)[] = [],
): Promise<void> {
  const db = getDb()
  const generated = await Promise.all(
    assets.map((a) => (a.kind === 'image' ? variationPath(a.path) : Promise.resolve(null))),
  )

  const stmt = db.prepare(
    `INSERT INTO post_media (post_id, kind, local_path, generated_path, alt_text, position)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    db.prepare('DELETE FROM post_media WHERE post_id = ?').run(postId)
    assets.forEach((a, i) => {
      stmt.run(postId, a.kind, a.path, generated[i], altTexts[i] ?? null, i)
    })
  })()

  logInfo('media', `게시물 #${postId} 에 미디어 ${assets.length}개 배정`, {
    files: assets.map((a) => a.filename),
    변형: generated.filter(Boolean).length,
  })
}

/* ── 사용 완료 ────────────────────────────────────────────── */

/**
 * 게시 성공 후 원본을 media/used 로 옮긴다 ("1회 사용 후 아카이브" 정책).
 * 파일 이동이 실패해도 게시는 이미 끝났으므로 경고만 남긴다.
 */
export async function markUsed(postId: number): Promise<void> {
  const db = getDb()
  const rows = db
    .prepare("SELECT * FROM media_assets WHERE used_by_post_id=? AND status='reserved'")
    .all(postId) as MediaAssetRow[]
  if (rows.length === 0) return

  await ensureMediaDirs()
  const update = db.prepare(
    `UPDATE media_assets SET status='used', path=?, used_at=${SQL_NOW} WHERE id=?`,
  )

  for (const row of rows) {
    let newPath = row.path
    try {
      if (!isInsideMedia(row.path)) throw new Error('media/ 밖의 경로입니다.')
      const dest = await uniquePath(USED_DIR, path.basename(row.path))
      await fs.rename(row.path, dest)
      newPath = dest
    } catch (e) {
      logWarn('media', `${row.filename} 을 used 로 옮기지 못했습니다`, { error: e })
    }
    update.run(newPath, row.id)
  }

  // post_media 의 경로도 새 위치로 갱신한다 — 미디어 화면에서 미리보기가 깨지지 않게
  const media = db
    .prepare('SELECT id, local_path FROM post_media WHERE post_id=?')
    .all(postId) as { id: number; local_path: string }[]
  const fix = db.prepare('UPDATE post_media SET local_path=? WHERE id=?')
  for (const m of media) {
    const moved = rows.find((r) => r.filename === path.basename(m.local_path))
    if (!moved) continue
    const after = db.prepare('SELECT path FROM media_assets WHERE id=?').get(moved.id) as
      | { path: string }
      | undefined
    if (after?.path && after.path !== m.local_path) fix.run(after.path, m.id)
  }

  logInfo('media', `게시물 #${postId} 의 미디어 ${rows.length}개를 used 로 아카이브`, {
    files: rows.map((r) => relativeToProject(r.path)),
  })
}
