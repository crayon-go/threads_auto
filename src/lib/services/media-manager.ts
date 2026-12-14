/** Media lifecycle changes DB state, never the paths or files retained by posted history. */
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { logError, logInfo, logWarn } from '@/lib/activity-log'
import { getDb } from '@/lib/db'
import { fileDigest } from '@/lib/media/file-hash'
import { checkImage, readImageInfo } from '@/lib/media/image-prep'
import { INBOX_DIR, UPLOAD_DIR, ensureMediaDirs, relativeToProject, isInsideMedia, safeFilename } from '@/lib/media/paths'
import { detectKind, validateSize, type MediaKind } from '@/lib/media/spec'
import { isUploadKey, validateBrowserUploads } from '../media/upload-rules'
import { assetMutationBlocked, invalidateMediaPost, releasePostAssets } from '@/lib/services/media-bindings'
import { captureAssetSnapshot, type MediaSnapshot } from '@/lib/services/media-integrity'
import { USABLE_SCREEN_SQL, type ScreenState } from '@/lib/services/media-screener'
import { personConfirmedSql } from './person-confirm'
import { applyOriginalCopy, variationPath, recoverStuckVariations } from '@/lib/services/media-variants'
import { SQL_NOW } from '@/lib/time'
import { priorityFirst } from '@/lib/services/media-priority'
import { freshScene } from '@/lib/services/media-freshness'

export { variationPath, ensureVariation, MAX_VARIATION_ATTEMPTS, type VariationOutcome } from '@/lib/services/media-variants'

export type AssetStatus = 'inbox' | 'reserved' | 'used' | 'missing' | 'rejected'
export type AssetSubject = 'person' | 'scene' | null
export type MediaAssetRow = {
  id: number
  filename: string
  path: string
  kind: MediaKind
  bytes: number | null
  status: AssetStatus
  note: string | null
  used_by_post_id: number | null
  variation_attempts: number
  screen_state: ScreenState
  screen_reason: string | null
  screen_flags: string | null
  screened_at: string | null
  subject: AssetSubject
  category: string | null
  /** 찍은 곳 키 (lib/media/categories.ts REGIONS). NULL 은 아직 안 매김, 'unknown' 은 봤지만 알 수 없음 */
  region?: string | null
  /** 인물 사진에 나오는 사람 수 (PEOPLE_COUNTS). NULL 은 아직 안 매김 */
  people?: string | null
  /** 인물 사진의 글자 (TEXT_MARKS: overlay·scene·no). NULL 은 아직 안 매김 */
  has_text?: string | null
  created_at: string
  used_at: string | null
  source_sha256: string | null
  active_variant_id: number | null
  /** AI 티 처리 상태 — retrying·fixed·failed (원본에서 한 번 다시 만든다) */
  ai_look_state?: 'retrying' | 'fixed' | 'failed' | null
  ai_look_reason?: string | null
  ai_look_retried_at?: string | null
  /** 격리 이력 — 사람이 격리를 풀어 줄 때의 짧은 사유 */
  released_reason?: string | null
  /** 우선 사진으로 표시한 시각 — 사진 글을 쓸 때 이 사진들부터, 먼저 누른 것부터 쓴다 */
  priority_at?: string | null
  /** 사람이 게시를 확인한 변형본 (인물 사진). active_variant_id 와 같을 때만 유효 */
  confirmed_variant_id: number | null
  variation_token: string | null
  variation_started_at: string | null
  deleted_at: string | null
  set_aside_at: string | null
  import_key: string | null
  import_fingerprint: string | null
}

/** 쿠팡글 상품 사진(category='coupang', coupang/photo.ts)은 사진 메뉴의 목록·집계에서 뺀다 — 사람이 넣은 사진이 아니다 */
const NOT_COUPANG = "category IS NOT 'coupang'"

export function listAssets(status?: AssetStatus[]): MediaAssetRow[] {
  const filter = status?.length ? ` AND status IN (${status.map(() => '?').join(',')})` : ''
  return getDb().prepare(`SELECT * FROM media_assets WHERE deleted_at IS NULL AND ${NOT_COUPANG}${filter} ORDER BY id DESC`)
    .all(...(status ?? [])) as MediaAssetRow[]
}

export function listUsableAssets(kind?: MediaKind): MediaAssetRow[] {
  return getDb().prepare(`SELECT * FROM media_assets WHERE deleted_at IS NULL AND variation_token IS NULL
    AND status='inbox' AND used_by_post_id IS NULL AND set_aside_at IS NULL AND ${USABLE_SCREEN_SQL} AND ${personConfirmedSql()}${kind ? ' AND kind=?' : ''} ORDER BY id`)
    .all(...(kind ? [kind] : [])) as MediaAssetRow[]
}

export function countAssets(): Record<AssetStatus, number> {
  const rows = getDb().prepare(`SELECT status, COUNT(*) AS c FROM media_assets WHERE deleted_at IS NULL AND ${NOT_COUPANG} GROUP BY status`)
    .all() as { status: AssetStatus; c: number }[]
  const out = { inbox: 0, reserved: 0, used: 0, missing: 0, rejected: 0 }
  for (const row of rows) out[row.status] = row.c
  return out
}

/** Exact-path fallback is only for persisted legacy attachments without asset identity. */
export function relatedAssetPosts(assetId: number): { id: number }[] {
  return getDb().prepare(`SELECT p.id FROM posts p JOIN media_assets a ON a.id=?
    WHERE p.id=a.used_by_post_id OR EXISTS (SELECT 1 FROM post_media m WHERE m.post_id=p.id
      AND (m.asset_id=a.id OR (m.asset_id IS NULL AND m.local_path=a.path)))`).all(assetId) as { id: number }[]
}

/** Must be checked again inside the mutation transaction after any async work. */
export function assetLifecycleError(assetId: number): string | null {
  recoverStuckVariations(assetId)
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
  if (!asset || asset.deleted_at) return '자산을 찾을 수 없습니다.'
  if (asset.variation_token) return '변형 작업이 아직 끝나지 않았습니다. 취소 요청 후 잠시 기다려 주세요.'
  const blocked = assetMutationBlocked(assetId)
  if (blocked) return blocked
  for (const post of relatedAssetPosts(assetId)) {
    if (db.prepare(`SELECT 1 FROM posts WHERE id=? AND (generation_token IS NOT NULL
      OR status='publishing' OR publication_uncertain=1
      OR (status<>'published' AND threads_container_id IS NOT NULL AND container_fingerprint IS NULL))`).get(post.id)) {
      return '이 사진을 사용하는 글이 처리 중이거나 게시 결과 확인이 필요합니다. 완료 전에는 변경할 수 없습니다.'
    }
  }
  return null
}

export function invalidateAssetPosts(assetId: number, message: string): void {
  for (const post of relatedAssetPosts(assetId)) invalidateMediaPost(post.id, message)
}

function isImagePrepBusy(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'IMAGE_PREP_BUSY'
}

async function imageRejectReason(filePath: string): Promise<string | null> {
  try {
    return checkImage(await readImageInfo(filePath))
  } catch (e) {
    // Admission failure says nothing about the file and must never become a persisted rejection.
    if (isImagePrepBusy(e)) throw e
    return e instanceof Error ? e.message : '이미지를 읽을 수 없습니다.'
  }
}

export type ScanResult = {
  added: number
  missing: number
  skipped: string[]
  rejected: { filename: string; reason: string }[]
  errors?: string[]
}

/** 스캔 진행 — 새 파일 등록(new) 다음에 등록된 파일 확인(check). 파일마다 한 번 부른다 */
export type ScanStep = { phase: 'new' | 'check'; done: number; total: number; added: number; current: string | null }

export async function scanInbox(onStep?: (step: ScanStep) => void): Promise<ScanResult> {
  await ensureMediaDirs()
  const db = getDb()
  const result: ScanResult = { added: 0, missing: 0, skipped: [], rejected: [] }
  // 먼저 새 파일만 추려 몇 개인지 알린다 — 대량으로 넣었을 때 얼마나 남았는지 보여야 한다
  const fresh: { subject: 'scene'; name: string; abs: string }[] = []
  // 2026-12-13 사용자: 인물 사진은 쓰지 않는다 — inbox 만 본다
  for (const [dir, subject] of [[INBOX_DIR, 'scene']] as const) {
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch (error) {
      logError('media', `${relativeToProject(dir)} 를 읽을 수 없습니다`, { error })
      result.errors ??= []
      result.errors.push(`${relativeToProject(dir)} 폴더를 읽지 못했습니다.`)
      continue
    }
    for (const name of entries) {
      if (name.startsWith('.')) continue
      const abs = path.join(dir, name)
      // Archived rows retain their unique path and must never be reimported.
      if (db.prepare('SELECT id FROM media_assets WHERE path=?').get(abs)) continue
      fresh.push({ subject, name, abs })
    }
  }
  let done = 0
  for (const { subject, name, abs } of fresh) {
    onStep?.({ phase: 'new', done, total: fresh.length, added: result.added, current: name })
    done++
    if (db.prepare('SELECT id FROM media_assets WHERE path=?').get(abs)) continue
    const kind = detectKind(name)
    if (!kind) { result.skipped.push(name); continue }
    const stat = await fs.stat(abs).catch(() => null)
    if (!stat?.isFile()) continue
    const hash = await fileDigest(abs).catch(() => null)
    if (!hash) {
      result.errors ??= []
      result.errors.push(`${name}: 파일을 읽지 못했습니다. 다음 스캔에서 다시 확인합니다.`)
      continue
    }
    let reason: string | null
    try {
      reason = validateSize(kind, stat.size) ?? (kind === 'image' ? await imageRejectReason(abs) : null)
    } catch (error) {
      if (!isImagePrepBusy(error)) throw error
      result.skipped.push(name)
      continue
    }
    if (await fileDigest(abs).catch(() => null) !== hash) continue
    const inserted = db.prepare(`INSERT INTO media_assets
      (filename, path, kind, bytes, status, note, subject, source_sha256, screen_state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ${SQL_NOW}) ON CONFLICT(path) DO NOTHING RETURNING *`)
      .get(name, abs, kind, stat.size, reason ? 'rejected' : 'inbox', reason, subject, hash) as MediaAssetRow | undefined
    if (inserted) {
      result.added++
      if (reason) result.rejected.push({ filename: name, reason })
      else await readyForPosting(inserted)
    }
  }
  // 사본을 못 만든 사진은 다음 스캔(10분마다)에서 다시 만든다
  for (const asset of missingPostingCopies()) await readyForPosting(asset)
  const tracked = listAssets()
  let checked = 0
  for (const asset of tracked) {
    onStep?.({ phase: 'check', done: checked++, total: tracked.length, added: result.added, current: asset.filename })
    if (assetLifecycleError(asset.id)) continue
    const hash = await fileDigest(asset.path).catch(() => null)
    if (hash === asset.source_sha256 && hash !== null) continue
    const outcome = await recheck(asset.id)
    if (!outcome.ok && outcome.message === '파일이 없습니다.' && asset.status !== 'missing') result.missing++
  }
  return result
}

/**
 * 게시용 사본 — 2026-12-13 사용자: 사진은 변형·AI 분류·검사 없이 올린 그대로 쓴다.
 * 위치·기기 메타데이터만 지운 사본(applyOriginalCopy, 몇 초·비용 없음)을 바로 만든다. 게시는 사본이 있어야 쓴다.
 */
async function readyForPosting(asset: MediaAssetRow): Promise<void> {
  if (asset.kind !== 'image' || asset.subject !== 'scene' || asset.status !== 'inbox') return
  const outcome = await applyOriginalCopy(asset).catch((error: unknown) => ({ status: 'failed' as const, reason: error instanceof Error ? error.message : String(error) }))
  if (outcome.status !== 'created') {
    logWarn('media', `게시용 사본을 만들지 못했습니다: ${asset.filename}. 다음 폴더 스캔 때 다시 만듭니다.`, { outcome: outcome.status, ...('reason' in outcome ? { reason: outcome.reason } : {}) })
  }
}

/** 게시용 사본이 없는 인물없음 사진 */
function missingPostingCopies(): MediaAssetRow[] {
  return getDb().prepare(`SELECT * FROM media_assets WHERE kind='image' AND subject='scene' AND status='inbox'
    AND deleted_at IS NULL AND active_variant_id IS NULL AND variation_token IS NULL AND ${NOT_COUPANG}
    ORDER BY id LIMIT 50`).all() as MediaAssetRow[]
}

/** inbox 에서 비어 있는 이름 — 파일도 없고 DB 행(지운 사진의 기록 포함)도 가리키지 않는 이름. 같으면 -2, -3 을 붙인다 */
async function freeInboxPath(filename: string): Promise<string> {
  const ext = path.extname(filename)
  const base = path.basename(filename, ext)
  for (let i = 1; i < 500; i++) {
    const candidate = path.join(INBOX_DIR, i === 1 ? filename : `${base}-${i}${ext}`)
    if (getDb().prepare('SELECT 1 FROM media_assets WHERE path=?').get(candidate)) continue
    if (await fs.access(candidate).then(() => true, () => false)) continue
    return candidate
  }
  throw new Error('같은 이름의 파일이 너무 많습니다. media/inbox 를 정리하세요.')
}

export async function saveUpload(originalName: string, bytes: Buffer, subject: AssetSubject = 'scene', opts: { importKey?: string } = {})
  : Promise<{ ok: true; asset: MediaAssetRow; reused?: true } | { ok: false; error: string }> {
  if (opts.importKey !== undefined && !isUploadKey(opts.importKey)) return { ok: false, error: '업로드 요청 키가 올바르지 않습니다.' }
  if (subject !== null && subject !== 'person' && subject !== 'scene') return { ok: false, error: '인물 분류가 올바르지 않습니다.' }
  const kind = detectKind(originalName)
  if (!kind) return { ok: false, error: `${originalName}: JPG/PNG/MP4/MOV 만 올릴 수 있습니다.` }
  // Keep non-browser callers' existing size policy; keyed browser requests are capped.
  const invalid = validateBrowserUploads([{ name: originalName, size: opts.importKey ? bytes.length : Math.min(bytes.length, 1) }])
  if (invalid) return { ok: false, error: invalid }
  const tooBig = validateSize(kind, bytes.byteLength)
  if (tooBig) return { ok: false, error: `${originalName}: ${tooBig}` }
  const db = getDb()
  const hash = createHash('sha256').update(bytes).digest('hex')
  // Fixed-order, versioned request identity stays immutable when the source or metadata changes later.
  const fingerprint = opts.importKey ? createHash('sha256')
    .update(JSON.stringify([1, hash, originalName, subject])).digest('hex') : null
  const reuse = (asset: MediaAssetRow) => {
    if (!asset.import_fingerprint) return { ok: false as const, error: '이전 업로드의 요청 정보를 확인할 수 없습니다. 미디어 목록과 삭제함에서 저장 여부를 확인한 뒤 새 업로드를 선택하세요.' }
    if (asset.import_fingerprint !== fingerprint) return { ok: false as const, error: '같은 업로드 요청 키에 다른 파일 내용·이름·분류가 전달됐습니다. 원래 선택으로 재시도하세요.' }
    return { ok: true as const, asset, reused: true as const }
  }
  const existing = opts.importKey ? db.prepare('SELECT * FROM media_assets WHERE import_key=?').get(opts.importKey) as MediaAssetRow | undefined : undefined
  if (existing) return reuse(existing)

  const dest = path.join(UPLOAD_DIR, `${randomUUID()}${path.extname(originalName).toLowerCase()}`)
  let owned = false
  let registered = false
  try {
    await ensureMediaDirs()
    const file = await fs.open(dest, 'wx')
    owned = true
    try { await file.writeFile(bytes) } finally { await file.close() }
    if (kind === 'image') {
      const info = await readImageInfo(dest)
      const expected = /\.png$/i.test(originalName) ? 'png' : 'jpeg'
      const reason = info.format !== expected ? '파일 확장자와 실제 이미지 형식이 다릅니다.' : checkImage(info)
      if (reason) return { ok: false, error: `${originalName}: ${reason}` }
    }
    if (await fileDigest(dest) !== hash) return { ok: false, error: `${originalName}: 검증 중 저장된 파일이 변경됐습니다. 같은 선택으로 다시 업로드하세요.` }
    // inbox 에 원래 이름으로 둔다 (2026-12-14 사용자: 사진은 inbox 에 그대로).
    // 행을 먼저 만들고 파일을 그 이름으로 link 한다 — 폴더 스캐너가 이 파일을 보면 이미 등록된 것으로 알고 지나간다.
    // link 는 같은 이름이 있으면 실패해 덮어쓰지 않는다
    let uploaded: MediaAssetRow | undefined
    for (let attempt = 0; attempt < 5 && !uploaded; attempt++) {
      const candidate = await freeInboxPath(safeFilename(originalName))
      const row = db.prepare(`INSERT INTO media_assets
        (filename, path, kind, bytes, status, subject, source_sha256, import_key, import_fingerprint, screen_state, created_at)
        VALUES (?, ?, ?, ?, 'inbox', ?, ?, ?, ?, 'skipped', ${SQL_NOW})
        ON CONFLICT DO NOTHING RETURNING *`)
        .get(originalName, candidate, kind, bytes.byteLength, subject, hash, opts.importKey ?? null, fingerprint) as MediaAssetRow | undefined
      if (!row) {
        // Another request won the unique key while this copy was being decoded.
        const winner = opts.importKey ? db.prepare('SELECT * FROM media_assets WHERE import_key=?').get(opts.importKey) as MediaAssetRow | undefined : undefined
        if (winner) return reuse(winner)
        continue
      }
      try {
        await fs.link(dest, candidate)
        uploaded = row
      } catch (e) {
        db.prepare('DELETE FROM media_assets WHERE id=?').run(row.id)
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    if (!uploaded) return { ok: false, error: `${originalName}: inbox 에 저장하지 못했습니다. 같은 선택으로 다시 업로드하세요.` }
    registered = true
    // 임시 사본은 지운다 — 그 사이 누가 이 경로를 등록했으면 남겨 둔다
    const claimedElsewhere = (() => {
      try { return !!db.prepare('SELECT 1 FROM media_assets WHERE path=? LIMIT 1').get(dest) } catch { return true }
    })()
    if (!claimedElsewhere) await fs.unlink(dest).catch(() => {})
    await readyForPosting(uploaded)
    return { ok: true, asset: uploaded }
  } catch (error) {
    return { ok: false, error: `${originalName}: ${error instanceof Error ? error.message : '업로드에 실패했습니다.'}` }
  } finally {
    if (owned && !registered) {
      try {
        if (!db.prepare('SELECT id FROM media_assets WHERE path=?').get(dest)) await fs.unlink(dest)
      } catch {
        // Unknown ownership or failed cleanup: retain the copy, never override the upload result.
      }
    }
  }
}

/** Recheck records changed source identity without releasing reservation ownership. */
export async function recheck(assetId: number): Promise<{ ok: boolean; message: string }> {
  const db = getDb()
  const blocked = assetLifecycleError(assetId)
  if (blocked) return { ok: false, message: blocked }
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow
  const stat = await fs.stat(asset.path).catch(() => null)
  const hash = stat ? await fileDigest(asset.path).catch(() => null) : null
  let reason: string | null
  try {
    reason = !stat || !hash ? '파일이 없습니다.' : validateSize(asset.kind, stat.size)
      ?? (asset.kind === 'image' ? await imageRejectReason(asset.path) : null)
  } catch (error) {
    if (!isImagePrepBusy(error)) throw error
    return { ok: false, message: '이미지 처리 중입니다. 잠시 후 다시 검사해 주세요.' }
  }
  if (hash && await fileDigest(asset.path).catch(() => null) !== hash) {
    return { ok: false, message: '검사 중 파일이 변경됐습니다. 다시 검사하세요.' }
  }
  return db.transaction(() => {
    const blocked = assetLifecycleError(assetId)
    if (blocked) return { ok: false, message: blocked }
    const changed = !hash || asset.source_sha256 !== hash
    const status = asset.status === 'used' ? 'used' : asset.used_by_post_id !== null ? 'reserved'
      : !hash ? 'missing' : reason ? 'rejected' : 'inbox'
    const updated = db.prepare(`UPDATE media_assets SET source_sha256=?, bytes=?, status=?,
      note=CASE WHEN ? IS NOT NULL THEN ? WHEN status IN ('missing','rejected') THEN NULL ELSE note END,
      active_variant_id=CASE WHEN ? THEN NULL ELSE active_variant_id END,
      screen_state=CASE WHEN ? THEN 'pending' ELSE screen_state END,
      screened_at=CASE WHEN ? THEN NULL ELSE screened_at END,
      variation_attempts=CASE WHEN ? THEN 0 ELSE variation_attempts END
      WHERE id=? AND deleted_at IS NULL AND variation_token IS NULL AND source_sha256 IS ?
      AND path=? AND status=? AND used_by_post_id IS ? AND screened_at IS ? AND screen_state=?`)
      .run(hash, stat?.size ?? null, status, reason, reason, +changed, +changed, +changed, +changed,
        assetId, asset.source_sha256, asset.path, asset.status, asset.used_by_post_id, asset.screened_at, asset.screen_state)
    if (!updated.changes) return { ok: false, message: '자산 상태가 변경됐습니다. 다시 검사하세요.' }
    if (changed || reason) invalidateAssetPosts(assetId, '원본 파일이 변경됐거나 검사에 실패했습니다. 첨부와 본문을 다시 확인하세요.')
    return reason ? { ok: false, message: reason === '파일이 없습니다.' ? reason : `여전히 게시할 수 없습니다: ${reason}` }
      : { ok: true, message: changed ? '원본 변경을 반영했습니다. 사진 검사와 본문 재확인이 필요합니다.' : '파일 규격을 다시 검사했습니다.' }
  })()
}

export function setSubject(assetId: number, subject: Exclude<AssetSubject, null>): { ok: boolean; message: string } {
  return getDb().transaction(() => {
    const blocked = assetLifecycleError(assetId)
    if (blocked) return { ok: false, message: blocked }
    getDb().prepare('UPDATE media_assets SET subject=? WHERE id=? AND deleted_at IS NULL').run(subject, assetId)
    return { ok: true, message: subject === 'person' ? '인물 사진으로 분류했습니다.' : '인물 없는 사진으로 분류했습니다.' }
  })()
}

/** 글에 배정되지 않은 사진만 뺀다. 배정된 사진을 빼면 그 글의 첨부가 조용히 비기 때문이다. */
export function setAside(assetId: number, variationQueued: boolean): { ok: boolean; message: string } {
  const db = getDb()
  return db.transaction(() => {
    const blocked = assetLifecycleError(assetId)
    if (blocked) return { ok: false, message: blocked }
    if (variationQueued) return { ok: false, message: '변형이 대기 중입니다. 끝나거나 취소한 뒤 다시 누르세요.' }
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow
    if (asset.set_aside_at) return { ok: true, message: '이미 보관한 사진입니다.' }
    if (asset.status !== 'inbox' || asset.used_by_post_id !== null) {
      return { ok: false, message: asset.status === 'reserved'
        ? `게시물 #${asset.used_by_post_id} 에 배정된 사진입니다. 그 글에서 사진을 뺀 뒤 다시 누르세요.`
        : '미사용 사진만 보관할 수 있습니다.' }
    }
    const updated = db.prepare(`UPDATE media_assets SET set_aside_at=${SQL_NOW} WHERE id=? AND deleted_at IS NULL
      AND variation_token IS NULL AND status='inbox' AND used_by_post_id IS NULL AND set_aside_at IS NULL`).run(assetId)
    if (!updated.changes) return { ok: false, message: '사진 상태가 변경됐습니다. 목록을 새로고침하세요.' }
    logInfo('media', `보관: #${assetId} ${asset.filename}. 게시에는 쓰지 않습니다.`)
    return { ok: true, message: '보관했습니다. 글에는 쓰이지 않습니다.' }
  }).immediate()
}

export { priorityFirst }

/** 우선 사진 표시·해제. 게시에 쓴 사진·지운 사진은 바꾸지 않는다 */
export function setPriority(assetId: number, on: boolean): { ok: boolean; message: string } {
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=? AND deleted_at IS NULL').get(assetId) as MediaAssetRow | undefined
  if (!asset) return { ok: false, message: '사진을 찾을 수 없습니다.' }
  if (asset.status === 'used') return { ok: false, message: '이미 게시에 쓴 사진입니다.' }
  if (on === Boolean(asset.priority_at)) return { ok: true, message: on ? '이미 우선 사진입니다.' : '우선 사진이 아닙니다.' }
  db.prepare(`UPDATE media_assets SET priority_at=${on ? SQL_NOW : 'NULL'} WHERE id=? AND deleted_at IS NULL`).run(assetId)
  logInfo('media', `${on ? '우선 사진' : '우선 해제'}: #${assetId} ${asset.filename}`)
  return { ok: true, message: on ? '우선 사진으로 표시했습니다. 사진 글을 쓸 때 이 사진부터 씁니다.' : '우선 표시를 풀었습니다.' }
}

export function unsetAside(assetId: number): { ok: boolean; message: string } {
  const db = getDb()
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=? AND deleted_at IS NULL').get(assetId) as MediaAssetRow | undefined
  if (!asset) return { ok: false, message: '사진을 찾을 수 없습니다.' }
  if (!asset.set_aside_at) return { ok: true, message: '이미 라이브러리에 있는 사진입니다.' }
  db.prepare('UPDATE media_assets SET set_aside_at=NULL WHERE id=? AND set_aside_at=?').run(assetId, asset.set_aside_at)
  logInfo('media', `보관 해제: #${assetId} ${asset.filename}`)
  return { ok: true, message: '라이브러리로 되돌렸습니다. 다시 글에 쓰일 수 있습니다.' }
}

export async function trashAsset(assetId: number): Promise<{ ok: boolean; message: string }> {
  const db = getDb()
  return db.transaction(() => {
    const blocked = assetLifecycleError(assetId)
    if (blocked) return { ok: false, message: blocked }
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow
    if (asset.status === 'used') return { ok: false, message: '게시에 쓴 사진은 게시 기록이라 삭제할 수 없습니다. 게시물 → 사용한 이미지에서 확인하세요.' }
    const affected = relatedAssetPosts(assetId)
    for (const post of affected) {
      // Invalidation is the transactional permission gate; published history is immutable.
      if (!invalidateMediaPost(post.id, '첨부 사진을 삭제했습니다. 남은 첨부와 본문을 다시 확인하세요.')) continue
      db.prepare('DELETE FROM post_media WHERE post_id=? AND (asset_id=? OR (asset_id IS NULL AND local_path=?))')
        .run(post.id, assetId, asset.path)
      const remaining = db.prepare('SELECT kind FROM post_media WHERE post_id=? ORDER BY position').all(post.id) as { kind: string }[]
      // An empty result is pending, never an implicitly approved text-only fallback.
      const type = remaining.length > 1 ? 'CAROUSEL' : remaining[0]?.kind === 'image' ? 'IMAGE' : remaining.length ? 'VIDEO' : 'TEXT'
      db.prepare('UPDATE posts SET media_type=? WHERE id=?').run(type, post.id)
    }
    db.prepare(`UPDATE media_assets SET deleted_at=${SQL_NOW},
      status=CASE WHEN status='reserved' THEN 'inbox' ELSE status END,
      used_by_post_id=CASE WHEN status='reserved' THEN NULL ELSE used_by_post_id END
      WHERE id=? AND deleted_at IS NULL`).run(assetId)
    logInfo('media', `삭제(삭제함으로 이동): ${asset.filename}. 원본과 변형 파일은 보존합니다.`)
    return { ok: true, message: '삭제했습니다. 삭제함에서 복원하거나 완전히 지울 수 있습니다.' }
  })()
}

/**
 * 여러 장을 한 번에 삭제함으로 옮긴다 (카테고리 전체 삭제). 게시 예정 사진은 대기 중인 글이 깨지므로 남긴다.
 * 지우지 못한 것은 kept 로 돌려준다 — 화면이 그 카드만 되살린다.
 */
export async function trashAssets(ids: number[]): Promise<{ deleted: number; reserved: number; kept: number[]; error: string | null }> {
  const db = getDb()
  let deleted = 0
  let reserved = 0
  let error: string | null = null
  const kept: number[] = []
  for (const id of new Set(ids)) {
    const row = db.prepare('SELECT status, deleted_at FROM media_assets WHERE id=?').get(id) as { status: string; deleted_at: string | null } | undefined
    if (!row || row.deleted_at) continue
    if (row.status === 'reserved') { reserved++; kept.push(id); continue }
    const r = await trashAsset(id)
    if (r.ok) deleted++
    else { kept.push(id); error ??= r.message }
  }
  return { deleted, reserved, kept, error }
}

/** Restoring visibility is not approval, and never makes a used photo reusable. */
export async function restoreAsset(assetId: number): Promise<{ ok: boolean; message: string }> {
  const db = getDb()
  recoverStuckVariations(assetId)
  const asset = db.prepare('SELECT * FROM media_assets WHERE id=?').get(assetId) as MediaAssetRow | undefined
  if (!asset) return { ok: false, message: '삭제한 미디어를 찾을 수 없습니다.' }
  if (!asset.deleted_at) return { ok: true, message: '이미 목록에 복원된 미디어입니다.' }
  const blocked = assetMutationBlocked(assetId)
  if (blocked || asset.variation_token) return { ok: false, message: blocked ?? '변형 작업을 확인한 뒤 다시 복원하세요.' }
  // The asset lease prevents an older restore from undoing a later archive decision.
  const token = `restore:${randomUUID()}`
  const claimed = db.prepare(`UPDATE media_assets SET variation_token=?, variation_started_at=${SQL_NOW}
    WHERE id=? AND deleted_at=? AND variation_token IS NULL`).run(token, assetId, asset.deleted_at)
  if (claimed.changes !== 1) return { ok: false, message: '다른 작업이 미디어를 처리 중입니다. 잠시 후 다시 확인하세요.' }
  try {
    if (!isInsideMedia(asset.path) || !isInsideMedia(await fs.realpath(asset.path))) throw new Error('invalid path')
    const stat = await fs.stat(asset.path)
    if (!stat.isFile() || stat.size <= 0) throw new Error('missing file')
    const hash = await fileDigest(asset.path)
    let invalid = validateSize(asset.kind, stat.size)
    if (!invalid && asset.kind === 'image') {
      const info = await readImageInfo(asset.path)
      const expectedFormat = path.extname(asset.path).toLowerCase() === '.png' ? 'png' : 'jpeg'
      invalid = info.format !== expectedFormat ? '파일 확장자와 실제 이미지 형식이 다릅니다.' : checkImage(info)
    }
    if (invalid) return { ok: false, message: `파일을 확인한 뒤 복원하세요: ${invalid}` }
    const changedSource = hash !== asset.source_sha256
    let activeVariant = asset.active_variant_id
    if (changedSource) activeVariant = null
    if (activeVariant !== null) {
      const variant = db.prepare('SELECT asset_id,source_sha256,sha256,path FROM media_variants WHERE id=?').get(activeVariant) as
        | { asset_id: number; source_sha256: string; sha256: string; path: string } | undefined
      const usable = variant && variant.asset_id === assetId && variant.source_sha256 === hash && isInsideMedia(variant.path) &&
        await fs.realpath(variant.path).then(isInsideMedia).catch(() => false) &&
        await fileDigest(variant.path).catch(() => null) === variant.sha256
      if (!usable) activeVariant = null
    }
    if (await fileDigest(asset.path) !== hash) return { ok: false, message: '복원 중 파일이 변경됐습니다. 다시 확인하세요.' }
    return db.transaction(() => {
      const blocked = assetMutationBlocked(assetId)
      if (blocked) return { ok: false, message: blocked }
      const updated = db.prepare(`UPDATE media_assets SET deleted_at=NULL, source_sha256=@hash, bytes=@bytes,
        variation_token=NULL, variation_started_at=NULL,
        status=CASE WHEN status='used' THEN 'used' WHEN used_by_post_id IS NOT NULL THEN 'reserved' ELSE 'inbox' END,
        active_variant_id=@variant, screen_state=CASE WHEN @changed THEN 'pending' ELSE screen_state END,
        screened_at=CASE WHEN @changed THEN NULL ELSE screened_at END,
        screen_reason=CASE WHEN @changed THEN NULL ELSE screen_reason END,
        screen_flags=CASE WHEN @changed THEN NULL ELSE screen_flags END,
        variation_attempts=CASE WHEN @changed THEN 0 ELSE variation_attempts END,
        note=CASE WHEN @changed THEN '복원한 원본의 확인이 필요합니다. 다시 검사하세요.' ELSE note END
        WHERE id=@id AND deleted_at=@deleted AND path=@path AND source_sha256 IS @previousHash
          AND active_variant_id IS @previousVariant AND variation_token=@token
          AND status=@status AND used_by_post_id IS @owner AND screen_state=@screen AND screened_at IS @screened`)
        .run({ id: assetId, hash, bytes: stat.size, variant: activeVariant, changed: changedSource ? 1 : 0,
          deleted: asset.deleted_at, path: asset.path, previousHash: asset.source_sha256, previousVariant: asset.active_variant_id,
          status: asset.status, owner: asset.used_by_post_id, screen: asset.screen_state, screened: asset.screened_at, token })
      if (!updated.changes) return { ok: false, message: '미디어 상태가 변경됐습니다. 목록을 새로고침하세요.' }
      invalidateAssetPosts(assetId, '삭제한 사진을 복원했습니다. 첨부와 본문을 다시 확인하고 승인하세요.')
      logInfo('media', '삭제한 미디어를 목록에 복원했습니다', { assetId })
      return { ok: true, message: asset.status === 'used'
        ? '사용 완료 목록에 복원했습니다. 이미 사용한 사진을 다시 게시 대상으로 바꾸지는 않습니다.'
        : changedSource || activeVariant !== asset.active_variant_id
          ? '목록에 복원했습니다. 파일이 변경되었거나 변형본 확인이 필요해 다시 검사·검토해야 합니다.'
          : asset.set_aside_at
            ? '보관한 사진에 복원했습니다. 글에는 쓰이지 않습니다.'
            : '목록에 복원했습니다. 글을 자동으로 승인하거나 게시하지는 않습니다.' }
    }).immediate()
  } catch {
    return { ok: false, message: '삭제한 원본 파일을 확인할 수 없습니다. 파일 위치와 읽기 권한을 확인하세요. 삭제함에 그대로 두었습니다.' }
  } finally {
    db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?').run(assetId, token)
  }
}

export type PurgeResult = { ok: boolean; message: string; purged: number; kept: number; failed: number }

type PurgeTarget = { asset: MediaAssetRow; variants: { id: number; path: string }[] }

/** Any post row, published or not, is history that must keep its files and FK targets. */
function purgeKeepReason(asset: MediaAssetRow): string | null {
  const db = getDb()
  if (asset.used_by_post_id !== null) return 'post'
  const referenced = db.prepare(`SELECT 1 FROM post_media m WHERE m.asset_id=@id OR m.local_path=@path
    OR m.variant_id IN (SELECT id FROM media_variants WHERE asset_id=@id)
    OR m.generated_path IN (SELECT path FROM media_variants WHERE asset_id=@id) LIMIT 1`).get({ id: asset.id, path: asset.path })
  if (referenced) return 'post'
  if (assetMutationBlocked(asset.id)) return 'busy'
  return null
}

function pathSharedElsewhere(file: string, assetId: number): boolean {
  return !!getDb().prepare(`SELECT 1 FROM media_assets WHERE path=@file AND id<>@id
    UNION ALL SELECT 1 FROM media_variants WHERE path=@file AND asset_id<>@id
    UNION ALL SELECT 1 FROM post_media WHERE local_path=@file OR generated_path=@file
    UNION ALL SELECT 1 FROM studio_images WHERE path=@file LIMIT 1`).get({ file, id: assetId })
}

async function unlinkOwned(file: string): Promise<void> {
  if (!isInsideMedia(file)) throw new Error('outside media')
  const stat = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e })
  if (!stat) return
  if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('not a file')
  await fs.unlink(file).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
}

async function purgeOne(assetId: number): Promise<'purged' | 'kept' | 'failed'> {
  const db = getDb()
  const token = `purge:${randomUUID()}`
  const target = db.transaction((): PurgeTarget | 'kept' => {
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=? AND deleted_at IS NOT NULL').get(assetId) as MediaAssetRow | undefined
    if (!asset || asset.variation_token || purgeKeepReason(asset)) return 'kept'
    db.prepare(`UPDATE media_assets SET variation_token=?, variation_started_at=${SQL_NOW} WHERE id=?`).run(token, assetId)
    const variants = db.prepare('SELECT id, path FROM media_variants WHERE asset_id=?').all(assetId) as PurgeTarget['variants']
    return { asset, variants }
  }).immediate()
  if (target === 'kept') return 'kept'
  const release = () => db.prepare('UPDATE media_assets SET variation_token=NULL, variation_started_at=NULL WHERE id=? AND variation_token=?')
    .run(assetId, token)
  try {
    // The source goes last: while it exists a retry can still find and finish this asset.
    for (const file of [...target.variants.map((v) => v.path), target.asset.path]) {
      if (!pathSharedElsewhere(file, assetId)) await unlinkOwned(file)
    }
  } catch (error) {
    release()
    logError('media', `완전 삭제 실패: ${target.asset.filename}. 파일을 지우지 못해 삭제함에 남겼습니다.`, { error })
    return 'failed'
  }
  const done = db.transaction(() => {
    const asset = db.prepare('SELECT * FROM media_assets WHERE id=? AND variation_token=?').get(assetId, token) as MediaAssetRow | undefined
    if (!asset || purgeKeepReason(asset)) return false
    // 게시 확인한 인물 사진은 confirmed_variant_id 도 변형본을 가리킨다 — 같이 풀어야 변형본 행을 지울 수 있다 (2026-12-13)
    db.prepare('UPDATE media_assets SET active_variant_id=NULL, confirmed_variant_id=NULL WHERE id=?').run(assetId)
    db.prepare('UPDATE media_variants SET parent_variant_id=NULL WHERE asset_id=?').run(assetId)
    db.prepare('DELETE FROM media_variants WHERE asset_id=?').run(assetId)
    db.prepare('DELETE FROM media_assets WHERE id=?').run(assetId)
    return true
  }).immediate()
  if (!done) { release(); return 'kept' }
  return 'purged'
}

/** Irreversible. Rows or files that any post still points at are kept as publication history. */
export async function purgeArchivedAssets(): Promise<PurgeResult> {
  recoverStuckVariations()
  const ids = getDb().prepare('SELECT id FROM media_assets WHERE deleted_at IS NOT NULL ORDER BY id').all() as { id: number }[]
  const count = { purged: 0, kept: 0, failed: 0 }
  for (const { id } of ids) count[await purgeOne(id)]++
  if (!ids.length) return { ok: true, message: '삭제함이 이미 비어 있습니다.', ...count }
  if (count.purged) logInfo('media', `삭제함 비우기: ${count.purged}개 완전 삭제`, count)
  const notes = [
    count.kept ? `${count.kept}개는 글에 쓰였거나 처리 중이라 남겼습니다.` : '',
    count.failed ? `${count.failed}개는 파일을 지우지 못해 남겼습니다. 활동 로그를 확인하세요.` : '',
  ].filter(Boolean).join(' ')
  return { ok: count.failed === 0, message: `${count.purged}개를 완전히 삭제했습니다.${notes ? ` ${notes}` : ''}`, ...count }
}

/**
 * 사진 메뉴의 삭제 — 삭제함 없이 파일까지 바로 지운다 (2026-12-13 사용자: 보관·격리·삭제함 필요 없음). 되돌릴 수 없다.
 * 게시에 쓴 사진은 게시 기록이라 파일은 남기고 목록에서만 뺀다. 게시 예정 글에 붙어 있는 사진은 남긴다.
 */
export async function deletePhotos(ids: number[]): Promise<{ deleted: number; kept: number }> {
  recoverStuckVariations()
  const db = getDb()
  const out = { deleted: 0, kept: 0 }
  for (const id of new Set(ids)) {
    const row = db.prepare(`SELECT status, deleted_at FROM media_assets WHERE id=? AND ${NOT_COUPANG}`).get(id) as { status: string; deleted_at: string | null } | undefined
    if (!row || row.deleted_at) continue
    if (row.status === 'used') {
      // 올라간 사진(업로드 완료) — 게시 기록이라 행은 남기고 목록에서 빼며, 파일은 지운다 (2026-12-14 사용자: 폴더 정리)
      if (!db.prepare(`UPDATE media_assets SET deleted_at=${SQL_NOW} WHERE id=? AND status='used' AND deleted_at IS NULL AND variation_token IS NULL`).run(id).changes) { out.kept++; continue }
      const files = [(db.prepare('SELECT path FROM media_assets WHERE id=?').get(id) as { path: string }).path,
        ...(db.prepare('SELECT path FROM media_variants WHERE asset_id=?').all(id) as { path: string }[]).map((v) => v.path)]
      for (const file of files) if (!pathSharedElsewhere(file, id)) await unlinkOwned(file).catch(() => {})
      out.deleted++
      continue
    }
    if (row.status === 'reserved' || !(await trashAsset(id)).ok) { out.kept++; continue }
    // 지우지 못하고 남으면(글이 가리키는 파일) 목록에서는 빠진 채로 둔다
    await purgeOne(id)
    out.deleted++
  }
  if (out.deleted) logInfo('media', `사진 ${out.deleted}장 삭제 (파일까지)`, out)
  return out
}

/**
 * 격리된 사진을 삭제함을 거치지 않고 원본·변형 파일까지 바로 지운다 (되돌릴 수 없다).
 * 사람이 격리 탭에서 훑어보고 지우는 사진이라 삭제함에 다시 쌓을 이유가 없다.
 * 붙어 있던 미게시 글 정리는 보통 삭제(trashAsset)와 같고, 글에 쓰인 사진은 게시 기록이라 남긴다.
 */
export async function purgeBlockedAssets(ids: number[]): Promise<{ purged: number; kept: number[]; failed: number }> {
  recoverStuckVariations()
  const db = getDb()
  const out = { purged: 0, kept: [] as number[], failed: 0 }
  for (const id of new Set(ids)) {
    const row = db.prepare('SELECT screen_state, deleted_at FROM media_assets WHERE id=?').get(id) as { screen_state: string; deleted_at: string | null } | undefined
    if (!row) continue
    if (row.screen_state !== 'blocked') { out.kept.push(id); continue }
    if (!row.deleted_at && !(await trashAsset(id)).ok) { out.kept.push(id); continue }
    const r = await purgeOne(id)
    if (r === 'purged') out.purged++
    else { out.kept.push(id); if (r === 'failed') out.failed++ }
  }
  if (out.purged) logInfo('media', `격리 사진 완전 삭제: ${out.purged}개 (원본 포함)`, { kept: out.kept.length, failed: out.failed })
  return out
}

export async function reserveAssets(postId: number, count: number, kind: MediaKind, generationGuard?: () => boolean): Promise<MediaAssetRow[]> {
  recoverStuckVariations()
  const db = getDb()
  const candidates = listUsableAssets(kind).filter(freshScene)
  const ready = await Promise.all(candidates.map((a) => kind === 'image' ? variationPath(a.path) : Promise.resolve(null)))
  const ordered = priorityFirst([...candidates.filter((_, i) => ready[i]), ...candidates.filter((_, i) => !ready[i])])
  return db.transaction(() => {
    if (generationGuard && !generationGuard()) return []
    const stmt = db.prepare(`UPDATE media_assets SET status='reserved', used_by_post_id=? WHERE id=?
      AND deleted_at IS NULL AND variation_token IS NULL AND status='inbox' AND used_by_post_id IS NULL
      AND set_aside_at IS NULL AND ${USABLE_SCREEN_SQL} AND ${personConfirmedSql()}`)
    const claimed: MediaAssetRow[] = []
    for (const row of ordered) {
      if (claimed.length >= count) break
      if (stmt.run(postId, row.id).changes === 1) claimed.push({ ...row, status: 'reserved', used_by_post_id: postId })
    }
    return claimed
  })()
}

/** Claim only the images shown during planning; never silently substitute other assets. */
export function reserveSelectedAssets(postId: number, snapshots: MediaSnapshot[], generationGuard?: () => boolean): MediaAssetRow[] {
  return getDb().transaction(() => {
    if ((generationGuard && !generationGuard()) || new Set(snapshots.map(s => s.assetId)).size !== snapshots.length) return []
    const rows = snapshots.map(snapshot => getDb().prepare(`SELECT * FROM media_assets WHERE id=? AND path=? AND kind=?
      AND source_sha256=? AND active_variant_id IS ? AND status='inbox' AND used_by_post_id IS NULL
      AND deleted_at IS NULL AND variation_token IS NULL AND set_aside_at IS NULL AND ${USABLE_SCREEN_SQL} AND ${personConfirmedSql()}`)
      .get(snapshot.assetId, snapshot.sourcePath, snapshot.kind, snapshot.sourceHash, snapshot.variantId) as MediaAssetRow | undefined)
    if (rows.some(row => !row)) return []
    for (const row of rows) getDb().prepare("UPDATE media_assets SET status='reserved',used_by_post_id=? WHERE id=?").run(postId, row!.id)
    return rows.map(row => ({ ...row!, status: 'reserved' as const, used_by_post_id: postId }))
  }).immediate()
}

export function releaseAssets(postId: number): void {
  releasePostAssets(postId)
}

export async function attachToPost(postId: number, assets: MediaAssetRow[], altTexts: (string | null)[] = []): Promise<void> {
  const snapshots = await Promise.all(assets.map((asset) => captureAssetSnapshot(asset.id)))
  const db = getDb()
  db.transaction(() => {
    if (!invalidateMediaPost(postId, '첨부가 변경됐습니다. 본문을 다시 확인하세요.')) throw new Error('게시물 상태가 변경됐습니다.')
    for (const snapshot of snapshots) {
      const current = db.prepare(`SELECT 1 FROM media_assets WHERE id=? AND status='reserved' AND used_by_post_id=?
        AND deleted_at IS NULL AND variation_token IS NULL AND source_sha256=? AND active_variant_id IS ?
        AND path=? AND kind=? AND ${USABLE_SCREEN_SQL} AND ${personConfirmedSql()}`)
        .get(snapshot.assetId, postId, snapshot.sourceHash, snapshot.variantId, snapshot.sourcePath, snapshot.kind)
      if (!current) throw new Error('첨부 자산 상태가 변경됐습니다. 다시 선택하세요.')
    }
    db.prepare('DELETE FROM post_media WHERE post_id=?').run(postId)
    const insert = db.prepare(`INSERT INTO post_media
      (post_id, asset_id, variant_id, kind, local_path, generated_path, source_sha256, media_sha256, alt_text, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    snapshots.forEach((s, i) => insert.run(postId, s.assetId, s.variantId, s.kind, s.sourcePath,
      s.variantId === null ? null : s.mediaPath, s.sourceHash, s.mediaHash, altTexts[i] ?? null, i))
  })()
}

/** Used is DB state only: source paths and every posted attachment remain stable. */
export async function markUsed(postId: number): Promise<void> {
  const ids = (getDb().prepare(`UPDATE media_assets SET status='used', used_at=${SQL_NOW}
    WHERE status='reserved' AND used_by_post_id=? AND id IN (SELECT asset_id FROM post_media WHERE post_id=?) RETURNING id`)
    .all(postId, postId) as { id: number }[]).map((r) => r.id)
  // 올라간 사진은 media/uploaded 로 — 지금 못 옮기면(게시 마무리 중) 다음 폴더 스캔(10분마다)에서 옮긴다
  if (ids.length) {
    void import('@/lib/services/media-folders').then(async (m) => { for (const id of ids) await m.organizeAsset(id) })
      .catch((error) => logWarn('media', '올라간 사진을 업로드 완료 폴더로 옮기지 못했습니다. 다음 스캔에서 다시 옮깁니다.', { postId, error }))
  }
}
