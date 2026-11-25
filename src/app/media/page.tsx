import path from 'node:path'
import Link from 'next/link'
import { Images, Upload } from 'lucide-react'
import { Alert, Card, CardTitle, EmptyState, LinkButton, PageHeader, Stat } from '@/components/ui'
import { imageEnvNames, isAzureImageConfigured } from '@/lib/clients/azure-image'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { mediaPreviewUrl } from '@/lib/clients/media-host'
import { getDb } from '@/lib/db'
import { CATEGORY_GROUPS, PEOPLE_COUNTS, PERSON_GROUPS, REGIONS, TEXT_MARKS, categoryGroupOf, categoryLabel, isCategoryKey, isPeopleKey, isPersonCategoryKey, isRegionKey, isTextMarkKey, regionLabel } from '@/lib/media/categories'
import { formatBytes } from '@/lib/media/spec'
import {
  MAX_VARIATION_ATTEMPTS,
  countAssets,
  listAssets,
  type MediaAssetRow,
} from '@/lib/services/media-manager'
import type { MediaVariantRow } from '@/lib/services/media-variants'
import { ORIGINAL_COPY_GUIDE } from '@/lib/original-copy'
import {
  countUncategorized,
  isBulkCategorizeRunning,
  isBulkScreenRunning,
  bulkScreenProgress,
  screenFlagLabels,
} from '@/lib/services/media-screener'
import { shortScreenReason } from '@/lib/media/screen-reason'
import { variationProgress } from '@/lib/services/variation-queue'
import { getSettings } from '@/lib/settings'
import { formatSeoul, timeAgo } from '@/lib/time'
import { nextScreenRun } from '@/lib/scheduler/screen-schedule'
import { nextVariationRun } from '@/lib/scheduler/variation-schedule'
import { AssetCard, type AssetView } from './asset-card'
import { CategoryDelete } from './category-delete'
import { ConfirmSelection } from './confirm-selection'
import { ScreenPanel } from './screen-panel'
import { ScreenAuto } from './screen-auto'
import { VariationAuto } from './variation-auto'
import { UploadForm } from './upload-form'
import { VariationBar, VariationTracker } from './variation-tracker'
import { ArchivedMedia } from './archived-media'
import { AsideMedia } from './aside-media'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 60

/**
 * 라이브러리 하위 화면. 인물 유무는 게시 때 갈라 쓰는 기준이라 카테고리보다 한 단계
 * 위에 두고 사이드바(app-shell)의 하위 메뉴로 고른다. 여기서는 라벨과 필터만 맡는다.
 */
const VIEWS = {
  all: '전체',
  person: '인물',
  scene: '인물 없음',
  unsorted: '미분류',
  blocked: '격리',
} as const

type ViewKey = keyof typeof VIEWS

/** 격리 사유 (2026-11-18 사용자: 격리 메뉴에서 이유별로 보기). AI 티는 글자만 뭉개진 것과 그 밖의 흔적을 나눈다 */
const WHYS = {
  name: '본인이 아닌 이름',
  uniform: '다른 항공사 승무복',
  ai_text: 'AI 티 — 글자',
  ai_other: 'AI 티 — 그 밖',
  unreadable: '파일을 못 읽음',
  other: '그 밖',
} as const
type WhyKey = keyof typeof WHYS

/** 격리된 사진이 어디서 왔는지 (2026-11-20 사용자: 인물 없음에서 격리됐는지 인물에서 격리됐는지 구분) */
const FROMS = { person: '인물', scene: '인물 없음', none: '미분류' } as const
type FromKey = keyof typeof FROMS
const fromOf = (subject: string | null): FromKey => subject === 'person' ? 'person' : subject === 'scene' ? 'scene' : 'none'

/** 격리된 사진의 사유 키 — 검사가 붙인 flags 와 사유 문구로 나눈다. 여러 사유면 각 칸에 모두 든다 */
function whysOf(flagsJson: string | null, reason: string | null): WhyKey[] {
  let flags: string[] = []
  try { const parsed: unknown = JSON.parse(flagsJson ?? '[]'); if (Array.isArray(parsed)) flags = parsed.filter((f): f is string => typeof f === 'string') } catch { /* 잘못된 값은 사유 없음 */ }
  const out = new Set<WhyKey>()
  for (const f of flags) {
    if (f === 'name' || f === 'uniform' || f === 'unreadable') out.add(f)
    else if (f === 'ai_look') out.add((reason ?? '').startsWith('AI 티(글자)') ? 'ai_text' : 'ai_other')
  }
  return out.size ? [...out] : ['other']
}

/**
 * 인물 사진의 게시 확인 상태 (2026-11-24 사용자: 확인된 것과 안 된 것을 나눠 보기). 인물 사진은 확인돼야 게시에 쓰인다.
 * 변형본이 없으면 아직 확인할 수 없어 따로 둔다.
 */
const CONFIRMS = { done: '게시 확인됨', todo: '확인 전', novar: '변형 전' } as const
type ConfirmKey = keyof typeof CONFIRMS
const confirmOf = (v: { personConfirmed?: boolean; activeVariantId: number | null }): ConfirmKey =>
  v.personConfirmed ? 'done' : v.activeVariantId !== null ? 'todo' : 'novar'

/** 변형본 유무 필터. 어느 화면에서든 겹쳐 쓸 수 있다 (인물 없음 + 변형 없음 등). */
const VARS = {
  done: '변형 완료',
  none: '변형 없음',
  failed: '변형 실패',
} as const

type VarKey = keyof typeof VARS

export default async function MediaPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; cat?: string; var?: string; cats?: string; before?: string; page?: string; region?: string; people?: string; why?: string; text?: string; from?: string; confirm?: string }>
}) {
  const params = await searchParams
  const archivedCount = (getDb().prepare('SELECT COUNT(*) AS n FROM media_assets WHERE deleted_at IS NOT NULL').get() as { n: number }).n
  if (params.view === 'archived') {
    const cursor = Number(params.before)
    const before = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : Number.MAX_SAFE_INTEGER
    // 인물 / 인물 없음 / 미분류로 나눠 본다 (2026-11-22 사용자) — 격리함의 '구분' 과 같은 기준
    const from: FromKey | null = params.from && Object.hasOwn(FROMS, params.from) ? params.from as FromKey : null
    const fromCounts = new Map((getDb().prepare(`SELECT CASE subject WHEN 'person' THEN 'person' WHEN 'scene' THEN 'scene' ELSE 'none' END AS k,
      COUNT(*) AS n FROM media_assets WHERE deleted_at IS NOT NULL GROUP BY k`).all() as { k: FromKey; n: number }[]).map((r) => [r.k, r.n]))
    const fromSql = { person: " AND a.subject='person'", scene: " AND a.subject='scene'", none: " AND a.subject IS NOT 'person' AND a.subject IS NOT 'scene'" }
    const rows = getDb().prepare(`SELECT a.*, v.path AS variant_path, v.sha256 AS variant_hash
      FROM media_assets a LEFT JOIN media_variants v ON v.id=a.active_variant_id AND v.asset_id=a.id
        AND v.source_sha256=a.source_sha256 AND a.kind='image'
      WHERE a.deleted_at IS NOT NULL AND a.id<?${from ? fromSql[from] : ''} ORDER BY a.id DESC LIMIT 51`).all(before) as
      (MediaAssetRow & { variant_path: string | null; variant_hash: string | null })[]
    const shown = rows.slice(0, 50)
    const archivedHref = (patch: { from?: FromKey | null; before?: number }) => {
      const q = new URLSearchParams({ view: 'archived' })
      const nextFrom = patch.from === undefined ? from : patch.from
      if (nextFrom) q.set('from', nextFrom)
      if (patch.before) q.set('before', String(patch.before))
      return `/media?${q}`
    }
    return <>
      <PageHeader title="삭제함" description={`${archivedCount}개`} />
      <div className="mb-3 flex gap-2"><LinkButton href="/media">라이브러리로</LinkButton>
        {params.before ? <LinkButton href={archivedHref({})}>처음으로</LinkButton> : null}</div>
      {archivedCount > 0 ? (
        <nav aria-label="삭제함 구분" className="mb-3 flex flex-wrap items-start gap-x-3 gap-y-1.5 rounded-[var(--radius-md)] border border-border bg-muted/40 px-2.5 py-2">
          <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">구분</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            <FilterPill href={archivedHref({ from: null })} label="전체" count={archivedCount} active={!from} />
            {(Object.entries(FROMS) as [FromKey, string][]).map(([key, label]) => {
              const n = fromCounts.get(key) ?? 0
              if (n === 0 && from !== key) return null
              return <FilterPill key={key} href={archivedHref({ from: key })} label={label} count={n} active={from === key} />
            })}
          </div>
        </nav>
      ) : null}
      <ArchivedMedia total={archivedCount} assets={shown.map((asset) => ({
        id: asset.id, filename: asset.filename, kind: asset.kind, used: asset.status === 'used', setAside: asset.set_aside_at !== null, when: timeAgo(asset.deleted_at),
        previewUrl: mediaPreviewUrl(asset.variant_path ?? asset.path, asset.kind === 'image' ? 480 : undefined, asset.variant_hash ?? asset.source_sha256 ?? undefined),
        fullUrl: mediaPreviewUrl(asset.variant_path ?? asset.path, undefined, asset.variant_hash ?? asset.source_sha256 ?? undefined),
      }))} />
      {rows.length > 50 ? <div className="mt-3"><LinkButton href={archivedHref({ before: shown[shown.length - 1].id })}>다음 50개</LinkButton></div> : null}
    </>
  }
  if (params.view === 'aside') {
    const rows = getDb().prepare(`SELECT a.*, v.path AS variant_path, v.sha256 AS variant_hash
      FROM media_assets a LEFT JOIN media_variants v ON v.id=a.active_variant_id AND v.asset_id=a.id
        AND v.source_sha256=a.source_sha256 AND a.kind='image'
      WHERE a.deleted_at IS NULL AND a.set_aside_at IS NOT NULL ORDER BY a.set_aside_at DESC, a.id DESC`).all() as
      (MediaAssetRow & { variant_path: string | null; variant_hash: string | null })[]
    // 라이브러리와 같은 원본·변형 대조 창에 쓸 변형 이력 (원본이 바뀌기 전 결과는 제외)
    const asideHistory = new Map<number, MediaVariantRow[]>()
    const imageIds = rows.filter((a) => a.kind === 'image' && a.variant_path).map((a) => a.id)
    if (imageIds.length) {
      for (const v of getDb().prepare(`SELECT v.* FROM media_variants v
        JOIN media_assets a ON a.id=v.asset_id AND a.source_sha256=v.source_sha256
        WHERE a.id IN (${imageIds.map(() => '?').join(',')}) ORDER BY v.id`).all(...imageIds) as MediaVariantRow[]) {
        asideHistory.set(v.asset_id, [...(asideHistory.get(v.asset_id) ?? []), v])
      }
    }
    return <>
      <PageHeader title="보관한 사진" description={`${rows.length}개 · 글에 배정되지 않습니다`} />
      <div className="mb-3 flex gap-2"><LinkButton href="/media">라이브러리로</LinkButton></div>
      <VariationTracker initial={variationProgress()}>
      <AsideMedia assets={rows.map((a) => {
        const file = a.variant_path ?? a.path
        const hash = a.variant_hash ?? a.source_sha256 ?? undefined
        const history = asideHistory.get(a.id) ?? []
        const compare = a.kind === 'image' && a.variant_path && a.active_variant_id ? {
          originalUrl: mediaPreviewUrl(a.path, undefined, a.source_sha256 ?? undefined)!,
          variationUrl: mediaPreviewUrl(a.variant_path, 900, a.variant_hash ?? undefined)!,
          activeVariantId: a.active_variant_id,
          variants: history.map((v, i) => ({
            id: v.id,
            thumbUrl: mediaPreviewUrl(v.path, 160, v.sha256),
            url: mediaPreviewUrl(v.path, 900, v.sha256),
            downloadUrl: mediaPreviewUrl(v.path, undefined, v.sha256),
            downloadName: `사진${a.id}-결과${i + 1}${path.extname(v.path).toLowerCase()}`,
            parentId: v.parent_variant_id,
            guide: v.guide,
            when: timeAgo(v.created_at),
          })),
        } : null
        return {
          compare,
          id: a.id, filename: a.filename, kind: a.kind, when: timeAgo(a.set_aside_at), variant: a.variant_path !== null,
          previewUrl: mediaPreviewUrl(file, a.kind === 'image' ? 480 : undefined, hash),
          fullUrl: mediaPreviewUrl(file, undefined, hash),
          downloadName: `사진${a.id}-${a.variant_path ? '변형본' : '원본'}${path.extname(file).toLowerCase()}`,
        }
      })} />
      </VariationTracker>
    </>
  }
  const view: ViewKey = params.view && Object.hasOwn(VIEWS, params.view) ? (params.view as ViewKey) : 'all'
  const hasCats = view === 'scene' || view === 'person'
  // 인물·인물 없음 모두 2단(상위 → 하위). cat 에는 상위 키(food·work) 나 하위 키(food_korean·crew_cabin) 가 온다
  const isScene = hasCats
  const subjectKey = view === 'person' ? 'person' : 'scene'
  const groups: { key: string; label: string; children: string[] }[] = view === 'person' ? PERSON_GROUPS : CATEGORY_GROUPS
  const validCat = (c: string) => (view === 'person' ? isPersonCategoryKey(c) : isCategoryKey(c)) || groups.some((g) => g.key === c)
  const cat = hasCats && params.cat && (validCat(params.cat) || params.cat === 'none') ? params.cat : null
  const activeGroup = isScene && cat && cat !== 'none' ? categoryGroupOf(cat) : null
  /** 이 카테고리 필터에 드는 키 — 상위면 하위 전부와 나누기 전 예전 키까지 */
  const catKeys = (c: string): string[] => {
    const g = isScene ? groups.find((x) => x.key === c) : undefined
    return g ? [...new Set<string>([g.key, ...g.children])] : [c]
  }
  const catName = (c: string): string =>
    c === 'none' ? '카테고리 없음'
      : groups.find((g) => g.key === c)?.label ?? categoryLabel(c, subjectKey) ?? c
  // 지역은 인물 없는 사진에만 쓴다 — 인물 메뉴에는 필요 없다 (2026-11-18 사용자)
  const withRegion = view === 'scene'
  const region = withRegion && params.region && (isRegionKey(params.region) || params.region === 'none') ? params.region : null
  // 인원은 인물 사진에만 — 1명 / 2명 이상 (2026-11-18 사용자)
  const withPeople = view === 'person'
  const people = withPeople && params.people && (isPeopleKey(params.people) || params.people === 'none') ? params.people : null
  // 명찰·사원증 말고 글자가 보이는지 — 인물 사진에만 (2026-11-18 사용자)
  const textMark = withPeople && params.text && (isTextMarkKey(params.text) || params.text === 'none') ? params.text : null
  const textName = (t: string): string => t === 'none' ? '글자 안 매김' : TEXT_MARKS[t as keyof typeof TEXT_MARKS] ?? t
  const confirm: ConfirmKey | null = withPeople && params.confirm && Object.hasOwn(CONFIRMS, params.confirm) ? params.confirm as ConfirmKey : null
  const peopleName = (p: string): string => p === 'none' ? '인원 안 매김' : PEOPLE_COUNTS[p as keyof typeof PEOPLE_COUNTS] ?? p
  const withWhy = view === 'blocked'
  const why: WhyKey | null = withWhy && params.why && Object.hasOwn(WHYS, params.why) ? params.why as WhyKey : null
  const from: FromKey | null = withWhy && params.from && Object.hasOwn(FROMS, params.from) ? params.from as FromKey : null
  const regionName = (r: string): string => r === 'none' ? '지역 안 매김' : REGIONS[r as keyof typeof REGIONS] ?? r
  const varFilter: VarKey | null = params.var && Object.hasOwn(VARS, params.var) ? (params.var as VarKey) : null
  const onlyFilledCats = params.cats === 'has'

  // 게시에 쓴 사진은 게시물 → 사용한 이미지에서 본다. 여기서는 앞으로 쓸 사진만 다룬다.
  const assets = listAssets(['inbox', 'reserved', 'missing', 'rejected']).filter((a) => !a.set_aside_at)
  const usedCount = countAssets().used
  const settings = getSettings()
  const azureReady = isAzureImageConfigured()
  const variationDisabledReason = !settings.image_variation_enabled
    ? '설정에서 사진 변형이 꺼져 있습니다.'
    : !azureReady ? '이미지 API 설정을 확인해 주세요.' : null

  // 화면에서는 등록 정보만 조회한다. 파일·해시 검증은 생성·승인·게시 단계에서 수행한다.
  const variants = getDb().prepare(`SELECT v.id, v.asset_id, v.path, v.sha256, v.guide FROM media_variants v
    JOIN media_assets a ON a.active_variant_id=v.id AND a.id=v.asset_id
      AND a.source_sha256=v.source_sha256
    WHERE a.deleted_at IS NULL AND a.set_aside_at IS NULL AND a.kind='image'
      AND a.status IN ('inbox','reserved','missing','rejected')`).all() as
      Pick<MediaVariantRow, 'id' | 'asset_id' | 'path' | 'sha256' | 'guide'>[]
  const variantByAsset = new Map(variants.map((v) => [v.asset_id, v]))
  const historyByAsset = new Map<number, MediaVariantRow[]>()
  // 전체 집계에는 메타데이터만 필요하다. 서명 URL·시각·변형 이력은 표시할 60장에만 만든다.
  const assetById = new Map(assets.map((a) => [a.id, a]))
  const toView = (a: MediaAssetRow, previews: boolean): AssetView => {
    const exists = a.status !== 'missing'
    const gen = variantByAsset.get(a.id)
    const failNote = !gen && a.variation_attempts > 0 ? a.note : null
    return {
      id: a.id,
      filename: a.filename,
      kind: a.kind,
      status: a.status,
      size: previews && a.bytes ? formatBytes(a.bytes) : '—',
      when: previews ? timeAgo(a.used_at ?? a.created_at) : '',
      screen: a.screen_state,
      screenReason: shortScreenReason(a.screen_reason),
      // 격리를 풀어 준 사진의 격리 이력 — 다시 격리되면 격리 사유가 대신 보인다
      releasedReason: a.screen_state !== 'blocked' ? a.released_reason ?? null : null,
      priority: Boolean(a.priority_at),
      screenFlags: previews ? screenFlagLabels(a.screen_flags) : [],
      canMosaic: a.screen_state === 'blocked' && a.kind === 'image' && a.status === 'inbox' && a.used_by_post_id === null
        && (a.screen_flags ?? '').includes('"name"'),
      aiLook: a.ai_look_state ? { state: a.ai_look_state, reason: a.ai_look_reason ?? null } : null,
      subject: a.subject,
      category: a.category,
      categoryLabel: categoryLabel(a.category, a.subject),
      region: a.region ?? null,
      regionLabel: regionLabel(a.region ?? null),
      people: a.people ?? null,
      whys: a.screen_state === 'blocked' ? whysOf(a.screen_flags, a.screen_reason) : [],
      peopleLabel: isPeopleKey(a.people) ? PEOPLE_COUNTS[a.people] : null,
      hasText: a.has_text ?? null,
      note: exists ? a.note : '파일이 media/ 에서 사라졌습니다.',
      previewUrl: previews && exists
        ? mediaPreviewUrl(a.path, a.kind === 'image' ? 480 : undefined, a.source_sha256 ?? undefined) : null,
      fullUrl: previews && exists ? mediaPreviewUrl(a.path, undefined, a.source_sha256 ?? undefined) : null,
      variationUrl: previews && gen ? mediaPreviewUrl(gen.path, 900, gen.sha256) : null,
      variationThumbUrl: previews && gen ? mediaPreviewUrl(gen.path, 480, gen.sha256) : null,
      activeVariantId: gen?.id ?? null,
      // AI 변형이 아니라 '원본 그대로 사용' 으로 등록한 사본인지
      variationIsOriginal: gen?.guide === ORIGINAL_COPY_GUIDE,
      personConfirmed: Boolean(gen && a.confirmed_variant_id === gen.id),
      variants: (historyByAsset.get(a.id) ?? []).map((v, i) => ({
        id: v.id,
        thumbUrl: mediaPreviewUrl(v.path, 160, v.sha256),
        url: mediaPreviewUrl(v.path, 900, v.sha256),
        // 폭 없이 서명하면 서빙 라우트가 줄이지 않고 파일 그대로 보낸다
        downloadUrl: mediaPreviewUrl(v.path, undefined, v.sha256),
        downloadName: `사진${a.id}-결과${i + 1}${path.extname(v.path).toLowerCase()}`,
        parentId: v.parent_variant_id,
        guide: v.guide,
        when: timeAgo(v.created_at),
      })),
      variationError: failNote ? failNote.replace(/^변형 실패:\s*/, '') : null,
      // 자동 재시도 한도에 도달해도 원본으로 대신 게시하지 않는다.
      variationGaveUp:
        a.kind === 'image' && !gen && a.variation_attempts >= MAX_VARIATION_ATTEMPTS,
      usedByPostId: a.used_by_post_id,
    }
  }
  const views = assets.map((a) => toView(a, false))

  const inbox = views.filter((v) => v.status === 'inbox')
  const reserved = views.filter((v) => v.status === 'reserved')
  // 규격 문제로 못 올리는 파일 (검사 격리와는 다른 사유다)
  const broken = views.filter((v) => v.status === 'rejected' || v.status === 'missing')
  const varied = views.filter((v) => v.activeVariantId !== null).length

  // 검사 상태만 집계한다. 사진의 최종 변형본 검증과는 별개다.
  const screened = inbox.filter((v) => v.screen === 'passed' || v.screen === 'skipped')
  const awaiting = inbox.filter((v) => v.screen === 'pending')
  const quarantined = views.filter((v) => v.screen === 'blocked')

  // 탭 분류 — 격리는 전용 탭에서만 보이게 다른 탭에서 뺀다 (같은 카드가 두 곳에 뜨면
  // "격리됐는데 왜 인물 탭에 있지" 가 된다)
  const notBlocked = views.filter((v) => v.screen !== 'blocked')
  const byView: Record<ViewKey, AssetView[]> = {
    all: views,
    person: notBlocked.filter((v) => v.subject === 'person'),
    scene: notBlocked.filter((v) => v.subject === 'scene'),
    unsorted: notBlocked.filter((v) => v.subject === null),
    blocked: quarantined,
  }

  // 인물·인물 없음 탭의 카테고리 칩. 0개인 카테고리도 기본으로 보여 준다 — 다 지우면 칩이 사라져 카테고리가 없어진 것처럼 보였다.
  // 카테고리 숫자는 지역과 상관없이 센다 — 지역을 고르면 숫자가 0 으로 사라져 다른 카테고리가 없어진 것처럼 보였다 (2026-11-15)
  const catViews = hasCats ? byView[view] : []
  const catCounts = new Map<string, number>()
  let uncategorized = 0
  for (const v of catViews) {
    if (v.categoryLabel && v.category) catCounts.set(v.category, (catCounts.get(v.category) ?? 0) + 1)
    else uncategorized++
  }

  let shown = byView[view]
  if (hasCats && cat) {
    const keys = catKeys(cat)
    shown = cat === 'none' ? shown.filter((v) => !v.categoryLabel) : shown.filter((v) => v.category !== null && keys.includes(v.category))
  }
  // 지역은 고른 카테고리 안에서 거르는 하위 조건이다 — 숫자도 그 카테고리 안에서 센다 (none: 아직 안 매김).
  // 전체에서 세면 해외여행에 없는 '그 외 아시아 1' 이 보이고, 누르면 빈 화면이 됐다
  const regionCounts = new Map<string, number>()
  const inCategory = shown.length
  if (withRegion) for (const v of shown) regionCounts.set(v.region ?? 'none', (regionCounts.get(v.region ?? 'none') ?? 0) + 1)
  if (region) shown = shown.filter((v) => (v.region ?? 'none') === region)
  // 인원도 고른 카테고리 안에서 센다
  const peopleCounts = new Map<string, number>()
  if (withPeople) for (const v of shown) peopleCounts.set(v.people ?? 'none', (peopleCounts.get(v.people ?? 'none') ?? 0) + 1)
  if (people) shown = shown.filter((v) => (v.people ?? 'none') === people)
  const textCounts = new Map<string, number>()
  const beforeText = shown.length
  if (withPeople) for (const v of shown) textCounts.set(v.hasText ?? 'none', (textCounts.get(v.hasText ?? 'none') ?? 0) + 1)
  if (textMark) shown = shown.filter((v) => (v.hasText ?? 'none') === textMark)
  // 게시 확인 — 인원·글자까지 고른 안에서 센다
  const confirmCounts = new Map<ConfirmKey, number>()
  const beforeConfirm = shown.length
  if (withPeople) for (const v of shown) confirmCounts.set(confirmOf(v), (confirmCounts.get(confirmOf(v)) ?? 0) + 1)
  if (confirm) shown = shown.filter((v) => confirmOf(v) === confirm)
  // 인물·인물 없음 구분 — 사유보다 먼저 거른다. 사유 숫자는 고른 구분 안에서 센다
  const fromCounts = new Map<FromKey, number>()
  const beforeFrom = shown.length
  if (withWhy) for (const v of shown) fromCounts.set(fromOf(v.subject), (fromCounts.get(fromOf(v.subject)) ?? 0) + 1)
  if (from) shown = shown.filter((v) => fromOf(v.subject) === from)
  // 격리 사유 — 격리 화면 안에서 센다
  const whyCounts = new Map<WhyKey, number>()
  const beforeWhy = shown.length
  if (withWhy) for (const v of shown) for (const w of (v.whys ?? []) as WhyKey[]) whyCounts.set(w, (whyCounts.get(w) ?? 0) + 1)
  if (why) shown = shown.filter((v) => ((v.whys ?? []) as WhyKey[]).includes(why))

  // 변형 필터 — 현재 화면(인물·카테고리 필터 적용 뒤)의 사진 중에서 센다
  const varOf = (v: AssetView): VarKey | null =>
    v.kind !== 'image' ? null : v.activeVariantId !== null ? 'done' : v.variationError ? 'failed' : 'none'
  const varCounts: Record<VarKey, number> = { done: 0, none: 0, failed: 0 }
  for (const v of shown) {
    const k = varOf(v)
    if (k) varCounts[k]++
  }
  const beforeVar = shown.length
  if (varFilter) shown = shown.filter((v) => varOf(v) === varFilter)

  // 한 화면에 수천 장을 그리면 브라우저가 느려진다 — 개수·필터·카테고리 삭제는 전체로, 카드는 쪽마다 그린다
  const pageCount = Math.max(1, Math.ceil(shown.length / PAGE_SIZE))
  const requested = Number(params.page)
  const page = Number.isSafeInteger(requested) ? Math.min(Math.max(requested, 1), pageCount) : 1
  const pageRows = shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  // 크게 보기의 변형 이력도 현재 쪽만 조회한다. 원본이 바뀌기 전 결과는 제외한다.
  if (pageRows.length) {
    const history = getDb().prepare(`SELECT v.* FROM media_variants v
      JOIN media_assets a ON a.id=v.asset_id AND a.source_sha256=v.source_sha256
      WHERE a.deleted_at IS NULL AND a.kind='image'
        AND a.id IN (${pageRows.map(() => '?').join(',')}) ORDER BY v.id`)
      .all(...pageRows.map((a) => a.id)) as MediaVariantRow[]
    for (const v of history) {
      const list = historyByAsset.get(v.asset_id)
      if (list) list.push(v)
      else historyByAsset.set(v.asset_id, [v])
    }
  }
  const pageItems = pageRows.map((v) => toView(assetById.get(v.id)!, true))
  // 한꺼번에 지우기 버튼의 범위 이름 — 고른 필터를 모두 넣는다. 필터가 없으면 빈 문자열(전체 삭제 버튼을 숨긴다)
  const deleteLabel = [cat ? catName(cat) : null, region ? regionName(region) : null, people ? peopleName(people) : null,
    textMark ? textName(textMark) : null, confirm ? CONFIRMS[confirm] : null, varFilter ? VARS[varFilter] : null].filter(Boolean).join(' · ')
  const deleteKey = `${view}-${cat ?? ''}-${region ?? ''}-${people ?? ''}-${textMark ?? ''}-${confirm ?? ''}-${varFilter ?? ''}`

  // 필터 링크는 다른 필터를 유지한 채 하나만 바꾼다
  const href = (patch: { var?: VarKey | null; cat?: string | null; cats?: boolean; page?: number; region?: string | null; people?: string | null; why?: WhyKey | null; text?: string | null; from?: FromKey | null; confirm?: ConfirmKey | null }) => {
    const q = new URLSearchParams()
    if (view !== 'all') q.set('view', view)
    const nextCat = patch.cat === undefined ? cat : patch.cat
    if (hasCats && nextCat) q.set('cat', nextCat)
    const nextRegion = patch.region === undefined ? region : patch.region
    if (withRegion && nextRegion) q.set('region', nextRegion)
    const nextPeople = patch.people === undefined ? people : patch.people
    if (withPeople && nextPeople) q.set('people', nextPeople)
    const nextWhy = patch.why === undefined ? why : patch.why
    if (withWhy && nextWhy) q.set('why', nextWhy)
    const nextFrom = patch.from === undefined ? from : patch.from
    if (withWhy && nextFrom) q.set('from', nextFrom)
    const nextText = patch.text === undefined ? textMark : patch.text
    if (withPeople && nextText) q.set('text', nextText)
    const nextConfirm = patch.confirm === undefined ? confirm : patch.confirm
    if (withPeople && nextConfirm) q.set('confirm', nextConfirm)
    const nextVar = patch.var === undefined ? varFilter : patch.var
    if (nextVar) q.set('var', nextVar)
    if (hasCats && (patch.cats ?? onlyFilledCats)) q.set('cats', 'has')
    // 필터를 바꾸면 첫 쪽으로 간다. 쪽만 바꿀 때는 page 를 준다
    if (patch.page && patch.page > 1) q.set('page', String(patch.page))
    const qs = q.toString()
    return qs ? `/media?${qs}` : '/media'
  }

  return (
    <>
      <PageHeader
        title="미디어"
        description="media/inbox_person = 인물 · media/inbox = 인물 없음"
        action={<div className="flex flex-col items-end gap-2">
          <ScreenAuto on={settings.media_screen_auto} time={settings.media_screen_time}
            next={settings.media_screen_auto ? formatSeoul(nextScreenRun().toISOString()) : null} />
          <VariationAuto on={settings.variation_auto} continuous={settings.variation_continuous}
            gapMin={settings.variation_gap_min} gapMax={settings.variation_gap_max}
            next={(() => { const at = nextVariationRun(); return at ? formatSeoul(at.toISOString()) : null })()} />
        </div>}
      />

      <div className="flex flex-col gap-3">
        <section className="grid grid-cols-2 gap-2 lg:grid-cols-5">
          <Stat
            label="검사 통과·생략"
            value={screened.length}
            sub={reserved.length ? `게시 예정 ${reserved.length}개` : undefined}
          />
          <Stat
            label="검사 대기"
            value={awaiting.length}
            tone={awaiting.length > 0 ? 'warn' : 'default'}
            sub={awaiting.length ? '검사 전에는 게시에 쓰이지 않습니다' : undefined}
          />
          <Stat
            label="검사 격리"
            value={quarantined.length}
            tone={quarantined.length > 0 ? 'danger' : 'default'}
            sub={quarantined.length ? '격리 탭에서 확인하세요' : undefined}
          />
          <Stat label="게시에 사용" value={usedCount} sub={usedCount ? '게시물 → 사용한 이미지' : undefined} />
          <Stat
            label="게시 불가"
            value={broken.length}
            tone={broken.length > 0 ? 'danger' : 'default'}
            sub={
              broken.length
                ? '규격 문제 — 아래에서 사유 확인'
                : varied > 0
                  ? `변형 준비됨 ${varied}개`
                  : undefined
            }
          />
        </section>

        {broken.length > 0 ? (
          <Alert tone="warn" title={`게시할 수 없는 파일이 ${broken.length}개 있습니다`}>
            {broken[0].note ?? '사유를 확인할 수 없습니다.'}
            {broken.length > 1 ? ` (외 ${broken.length - 1}개)` : ''} — 파일을 고친 뒤 각 카드의
            &lsquo;다시 검사&rsquo; 를 누르세요.
          </Alert>
        ) : null}

        <ScreenPanel
          pending={awaiting.length}
          blocked={quarantined.length}
          enabled={settings.media_screen_enabled}
          claudeReady={isClaudeConfigured()}
          running={isBulkScreenRunning()}
          uncategorized={countUncategorized()}
          categorizing={isBulkCategorizeRunning()}
          autoTime={settings.media_screen_auto ? settings.media_screen_time : null}
          stopped={bulkScreenProgress().stopped}
        />

        <Card as="section">
          <CardTitle icon={Upload}>파일 추가</CardTitle>
          <UploadForm />
        </Card>

        {!azureReady ? (
          <Alert tone="warn" title="이미지 변형이 비활성 상태입니다">
            <code className="font-mono">{imageEnvNames().join(', ')}</code> 설정이 없어 새 변형을 만들 수 없습니다.
            검증된 변형본이 없는 사진은 게시되지 않습니다.
          </Alert>
        ) : !settings.image_variation_enabled ? (
          <Alert tone="info" title="이미지 변형이 설정에서 꺼져 있습니다">
            새 변형을 만들지 않습니다. 검증된 변형본이 없는 사진은 게시되지 않으며, 설정에서 다시 켤 수 있습니다.
          </Alert>
        ) : null}

        {/* 변형 진행 상황은 카드마다 묻지 않고 여기서 한 번 폴링해 나눠 준다 */}
        <VariationTracker initial={variationProgress()}>
        {/* 쪽을 넘기면 화면 맨 위가 아니라 라이브러리 처음으로 간다 */}
        <div id="library" className="scroll-mt-[calc(var(--header-height)+8px)]">
        <Card as="section">
          <CardTitle
            icon={Images}
            action={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <VariationBar />
                {/* 미분류(폴더 구분 전에 등록된 것·studio 전송)는 있을 때만 알린다 */}
                {byView.unsorted.length > 0 ? (
                  <FilterPill
                    href="/media?view=unsorted"
                    label="미분류"
                    count={byView.unsorted.length}
                    active={view === 'unsorted'}
                    tone="warn"
                  />
                ) : null}
                <span className="text-xs text-muted-foreground">{shown.length}개</span>
              </div>
            }
          >
            미디어 라이브러리 — {VIEWS[view]}
          </CardTitle>

          {/* 필터 두 종류를 한 판에 줄로 나눠 둔다 — 붙어 있으면 한 카테고리가 줄바꿈된 것처럼 보였다 */}
          {hasCats || withWhy || varFilter || varCounts.done + varCounts.none + varCounts.failed > 0 ? (
            <div className="mb-3 divide-y divide-border overflow-hidden rounded-[var(--radius-md)] border border-border bg-muted/40">
              {hasCats ? (
                <nav aria-label="카테고리" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">카테고리</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    {/* 카테고리를 바꾸면 지역은 푼다 — 지역은 고른 카테고리 안의 하위 조건이다 */}
                    <FilterPill href={href({ cat: null, region: null, people: null, text: null })} label="전체" count={catViews.length} active={!cat} />
                    {groups.map((g) => ({ key: g.key, label: g.label, n: catKeys(g.key).reduce((sum, k) => sum + (catCounts.get(k) ?? 0), 0) }))
                    .map(({ key, label, n }) => {
                      const on = activeGroup?.key === key
                      if (onlyFilledCats && n === 0 && !on) return null
                      return (
                        <FilterPill key={key} href={href({ cat: key, region: null, people: null, text: null })} label={label} count={n} active={on} />
                      )
                    })}
                    {uncategorized > 0 || cat === 'none' ? (
                      <FilterPill
                        href={href({ cat: 'none', region: null, people: null, text: null })}
                        label="카테고리 없음"
                        count={uncategorized}
                        active={cat === 'none'}
                        tone="warn"
                      />
                    ) : null}
                  </div>
                  <span className="flex items-center gap-1 pt-1.5 text-xs text-muted-foreground">
                    <Link
                      href={href({ cats: false })}
                      aria-current={!onlyFilledCats ? 'true' : undefined}
                      className={!onlyFilledCats ? 'font-semibold text-foreground' : 'hover:text-foreground'}
                    >
                      전체 보기
                    </Link>
                    <span aria-hidden>·</span>
                    <Link
                      href={href({ cats: true })}
                      aria-current={onlyFilledCats ? 'true' : undefined}
                      className={onlyFilledCats ? 'font-semibold text-foreground' : 'hover:text-foreground'}
                    >
                      사진 있는 것만
                    </Link>
                  </span>
                </nav>
              ) : null}
              {/* 2단 — 하위가 있는 상위를 고르면 그 아래 하위 칩이 펼쳐진다 */}
              {activeGroup && activeGroup.children.length > 1 ? (
                <nav aria-label="세부 카테고리" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">세부</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ cat: activeGroup.key, region: null, people: null, text: null })} label={`${activeGroup.label} 전체`}
                      count={catKeys(activeGroup.key).reduce((sum, k) => sum + (catCounts.get(k) ?? 0), 0)} active={cat === activeGroup.key} />
                    {activeGroup.children.map((k) => (
                      <FilterPill key={k} href={href({ cat: k, region: null, people: null, text: null })} label={categoryLabel(k, subjectKey) ?? k} count={catCounts.get(k) ?? 0} active={cat === k} />
                    ))}
                    {catCounts.get(activeGroup.key) ? (
                      <span className="pt-0.5 text-xs text-muted-foreground" title="나누기 전에 분류된 사진입니다. 미디어 머리의 분류 버튼으로 다시 나눕니다">
                        나누기 전 {catCounts.get(activeGroup.key)}장
                      </span>
                    ) : null}
                  </div>
                </nav>
              ) : null}
              {/* 찍은 곳 — 고른 카테고리 안에서 거른다 ("식사" 안의 "일본"). 인물 없는 사진에만 */}
              {withRegion ? (
                <nav aria-label="지역" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">지역</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ region: null, people: null, text: null })} label="전체" count={inCategory} active={!region} />
                    {Object.entries(REGIONS).map(([key, label]) => {
                      const n = regionCounts.get(key) ?? 0
                      if (n === 0 && region !== key) return null
                      return <FilterPill key={key} href={href({ region: key })} label={label} count={n} active={region === key} />
                    })}
                    {regionCounts.get('none') || region === 'none' ? (
                      <FilterPill href={href({ region: 'none' })} label="아직 안 매김" count={regionCounts.get('none') ?? 0} active={region === 'none'} tone="warn" />
                    ) : null}
                  </div>
                </nav>
              ) : null}
              {/* 인물에서 격리됐는지 인물 없음에서 격리됐는지 — 격리 화면에만 */}
              {withWhy ? (
                <nav aria-label="격리 구분" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">구분</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ from: null })} label="전체" count={beforeFrom} active={!from} />
                    {(Object.entries(FROMS) as [FromKey, string][]).map(([key, label]) => {
                      const n = fromCounts.get(key) ?? 0
                      if (n === 0 && from !== key) return null
                      return <FilterPill key={key} href={href({ from: key })} label={label} count={n} active={from === key} />
                    })}
                  </div>
                </nav>
              ) : null}
              {/* 격리 사유 — 격리 화면에만 */}
              {withWhy ? (
                <nav aria-label="격리 사유" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">사유</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ why: null })} label="전체" count={beforeWhy} active={!why} />
                    {(Object.entries(WHYS) as [WhyKey, string][]).map(([key, label]) => {
                      const n = whyCounts.get(key) ?? 0
                      if (n === 0 && why !== key) return null
                      return <FilterPill key={key} href={href({ why: key })} label={label} count={n} active={why === key} />
                    })}
                  </div>
                </nav>
              ) : null}
              {/* 사진에 나오는 사람 수 — 인물 사진에만. 고른 카테고리 안에서 거른다 */}
              {withPeople ? (
                <nav aria-label="인원" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">인원</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ people: null })} label="전체" count={inCategory} active={!people} />
                    {Object.entries(PEOPLE_COUNTS).map(([key, label]) => (
                      <FilterPill key={key} href={href({ people: key })} label={label} count={peopleCounts.get(key) ?? 0} active={people === key} />
                    ))}
                    {peopleCounts.get('none') || people === 'none' ? (
                      <FilterPill href={href({ people: 'none' })} label="아직 안 매김" count={peopleCounts.get('none') ?? 0} active={people === 'none'} tone="warn" />
                    ) : null}
                  </div>
                </nav>
              ) : null}
              {/* 명찰·사원증 말고 글자가 보이는지 — 인물 사진에만. 인원까지 고른 안에서 거른다 */}
              {withPeople ? (
                <nav aria-label="글자" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">글자</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ text: null })} label="전체" count={beforeText} active={!textMark} />
                    {Object.entries(TEXT_MARKS).map(([key, label]) => (
                      <FilterPill key={key} href={href({ text: key })} label={label} count={textCounts.get(key) ?? 0} active={textMark === key} />
                    ))}
                    {textCounts.get('none') || textMark === 'none' ? (
                      <FilterPill href={href({ text: 'none' })} label="아직 안 매김" count={textCounts.get('none') ?? 0} active={textMark === 'none'} tone="warn" />
                    ) : null}
                  </div>
                </nav>
              ) : null}
              {/* 게시 확인 — 인물 사진은 확인돼야 글에 쓰인다 (2026-11-24 사용자) */}
              {withPeople ? (
                <nav aria-label="게시 확인" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">확인</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ confirm: null })} label="전체" count={beforeConfirm} active={!confirm} />
                    {(Object.entries(CONFIRMS) as [ConfirmKey, string][]).map(([key, label]) => (
                      <FilterPill key={key} href={href({ confirm: key })} label={label} count={confirmCounts.get(key) ?? 0} active={confirm === key}
                        tone={key === 'done' ? 'success' : key === 'todo' ? 'warn' : 'default'} />
                    ))}
                  </div>
                </nav>
              ) : null}
              {/* 변형본 유무. 이미지가 있는 화면이면 어디서든 보인다 — "아직 변형 안 된 사진만" 을 찾는 경로 */}
              {varFilter || varCounts.done + varCounts.none + varCounts.failed > 0 ? (
                <nav aria-label="변형 상태" className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-2.5 py-2">
                  <span className="w-14 shrink-0 pt-1.5 text-xs font-semibold text-foreground">변형</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <FilterPill href={href({ var: null })} label="전체" count={beforeVar} active={!varFilter} />
                    <FilterPill
                      href={href({ var: 'done' })}
                      label={VARS.done}
                      count={varCounts.done}
                      active={varFilter === 'done'}
                      tone="success"
                    />
                    <FilterPill
                      href={href({ var: 'none' })}
                      label={VARS.none}
                      count={varCounts.none}
                      active={varFilter === 'none'}
                    />
                    {varCounts.failed > 0 || varFilter === 'failed' ? (
                      <FilterPill
                        href={href({ var: 'failed' })}
                        label={VARS.failed}
                        count={varCounts.failed}
                        active={varFilter === 'failed'}
                        tone="danger"
                      />
                    ) : null}
                  </div>
                </nav>
              ) : null}
            </div>
          ) : null}

          {view === 'blocked' && shown.length > 0 ? (
            <div className="mb-2 flex flex-wrap justify-end gap-1.5">
              {/* 한 장씩 지우기 버겁다 (사용자, 2026-11-14) — 지금 보고 있는 쪽만 한 번에 지운다 */}
              {pageCount > 1 ? (
                <CategoryDelete
                  permanent
                  key={`blocked-page-${page}-${varFilter ?? ''}`}
                  ids={pageRows.filter((v) => v.status !== 'reserved').map((v) => v.id)}
                  reserved={pageRows.filter((v) => v.status === 'reserved').length}
                  label={`현재 페이지(${page}쪽)`}
                  action="현재 페이지 삭제"
                />
              ) : null}
              <CategoryDelete
                permanent
                key={`blocked-${varFilter ?? ''}`}
                ids={shown.filter((v) => v.status !== 'reserved').map((v) => v.id)}
                reserved={shown.filter((v) => v.status === 'reserved').length}
                label="격리"
              />
            </div>
          ) : null}

          {/* 지우는 범위 = 지금 화면에 보이는 사진 (카테고리·지역·변형 필터를 모두 건 것). 이름에도 지역을 넣는다 —
              '해외여행 전체 삭제' 로 보였는데 실제로는 해외여행 중 일본만 지워 헷갈렸다 (2026-11-15 사용자) */}
          {/* 현재 페이지 삭제는 필터와 상관없이 페이지가 둘 이상이면 (2026-11-25 사용자: 인물 없음 메뉴에 왜 없냐).
              전체 삭제는 필터를 하나라도 골랐을 때만 — 아무것도 안 고른 메뉴 전체(수천 장)를 한 번에 지우지 않게.
              이름에는 고른 필터를 모두 넣는다 — 지우는 범위와 이름이 같아야 한다 (2026-11-15) */}
          {view !== 'blocked' && view !== 'all' && shown.length > 0 && (pageCount > 1 || deleteLabel) ? (
            <div className="mb-2 flex flex-wrap justify-end gap-1.5">
              {pageCount > 1 ? (
                <CategoryDelete
                  key={`page-${page}-${deleteKey}`}
                  ids={pageRows.filter((v) => v.status !== 'reserved').map((v) => v.id)}
                  reserved={pageRows.filter((v) => v.status === 'reserved').length}
                  label={`현재 페이지(${page}쪽)`}
                  action="현재 페이지 삭제"
                />
              ) : null}
              {deleteLabel ? (
                <CategoryDelete
                  key={deleteKey}
                  ids={shown.filter((v) => v.status !== 'reserved').map((v) => v.id)}
                  reserved={shown.filter((v) => v.status === 'reserved').length}
                  label={deleteLabel}
                />
              ) : null}
            </div>
          ) : null}

          {view === 'blocked' && shown.length > 0 ? (
            <Alert tone="danger" title="검사에서 걸러진 사진입니다">
              사유를 확인하고 잘못 막힌 것은 &lsquo;통과로 되돌리기&rsquo;, 쓰지 않을 사진은
              &lsquo;완전 삭제&rsquo; 를 누르세요. 격리 사진은 삭제함을 거치지 않고 원본 파일까지 바로 지워지며 되돌릴 수 없습니다.
            </Alert>
          ) : null}

          {shown.length === 0 ? (
            <EmptyState
              icon={Images}
              title={
                varFilter
                  ? `${VARS[varFilter]} 사진이 없습니다`
                  : view === 'all'
                    ? '등록된 미디어가 없습니다'
                    : `${VIEWS[view]} 사진이 없습니다`
              }
              description={
                varFilter || cat
                  ? '선택한 필터에 맞는 미디어가 없습니다. 필터를 해제해 다른 미디어를 확인하세요.'
                  : view === 'blocked'
                  ? '검사에서 걸러진 사진이 없습니다.'
                  : view === 'person'
                    ? "인물 사진은 media/inbox_person 에 넣고 'inbox 다시 스캔' 을 누르세요."
                    : "위에서 파일을 업로드하거나, Finder 로 media/inbox 폴더에 넣고 'inbox 다시 스캔' 을 누르세요."
              }
              action={varFilter || cat || confirm
                ? <LinkButton href={view === 'all' ? '/media' : `/media?view=${view}`}>필터 해제</LinkButton>
                : undefined}
            />
          ) : (
            <>
              <ConfirmSelection
                key={`${view}-${cat ?? ''}-${varFilter ?? ''}-${confirm ?? ''}-${page}`}
                confirmable={pageItems.filter((v) => v.kind === 'image' && v.subject === 'person' && v.variationUrl &&
                  !v.personConfirmed && (v.status === 'inbox' || v.status === 'reserved')).map((v) => v.id)}
              >
              <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                {pageItems.map((v, i) => (
                  // 첫 줄(최대 5장)만 priority — 그 아래는 lazy 로 둔다
                  <AssetCard key={v.id} asset={v} priority={i < 5} variationDisabledReason={variationDisabledReason} />
                ))}
              </ul>
              </ConfirmSelection>
              {pageCount > 1 ? <Pager page={page} pageCount={pageCount} total={shown.length} href={(n) => `${href({ page: n })}#library`} /> : null}
            </>
          )}
        </Card>
        </div>
        </VariationTracker>
      </div>
    </>
  )
}

/** 쪽 번호. 지금 쪽 앞뒤 2쪽과 처음·끝만 보여 준다 */
function Pager({ page, pageCount, total, href }: { page: number; pageCount: number; total: number; href: (n: number) => string }) {
  const near = new Set([1, pageCount, page - 2, page - 1, page, page + 1, page + 2].filter((n) => n >= 1 && n <= pageCount))
  const pages = [...near].sort((a, b) => a - b)
  const cell = 'tnum inline-flex min-h-[44px] min-w-[36px] items-center justify-center rounded-[var(--radius-md)] border px-2 text-sm font-semibold md:min-h-[32px]'
  const from = (page - 1) * PAGE_SIZE + 1
  return (
    <nav aria-label="쪽" className="mt-3 flex flex-wrap items-center justify-center gap-1">
      {page > 1 ? <Link href={href(page - 1)} className={`${cell} border-border hover:bg-muted`}>이전</Link> : null}
      {pages.map((n, i) => (
        <span key={n} className="contents">
          {i > 0 && n - pages[i - 1] > 1 ? <span aria-hidden className="px-1 text-muted-foreground">…</span> : null}
          <Link href={href(n)} aria-current={n === page ? 'page' : undefined}
            className={`${cell} ${n === page ? 'border-foreground bg-foreground text-background' : 'border-border hover:bg-muted'}`}>
            {n}
          </Link>
        </span>
      ))}
      {page < pageCount ? <Link href={href(page + 1)} className={`${cell} border-border hover:bg-muted`}>다음</Link> : null}
      <span className="tnum ml-2 text-xs text-muted-foreground">{from}–{Math.min(page * PAGE_SIZE, total)} / {total}장</span>
    </nav>
  )
}

/** 눌러서 고르는 필터 버튼. 카테고리와 '미분류' 가 같은 모양을 쓴다. */
function FilterPill({
  href,
  label,
  count,
  active,
  tone = 'default',
}: {
  href: string
  label: string
  count: number
  active: boolean
  tone?: 'default' | 'warn' | 'success' | 'danger'
}) {
  // 사진이 있는 칸은 진하게, 0 인 칸은 테두리 없이 흐리게 — 둘이 비슷해 구분이 안 됐다
  const idle = {
    default: 'border-foreground/30 bg-card text-foreground shadow-sm hover:bg-muted',
    warn: 'border-[color-mix(in_srgb,var(--status-pending)_40%,transparent)] text-[var(--status-pending)] hover:bg-muted',
    success: 'border-[color-mix(in_srgb,var(--status-published)_40%,transparent)] text-[var(--status-published)] hover:bg-muted',
    danger: 'border-destructive/40 text-destructive hover:bg-muted',
  }[tone]
  const empty = 'border-transparent font-normal text-muted-foreground/45 hover:bg-muted hover:text-muted-foreground'
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={`rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors ${
        active ? 'border-foreground bg-foreground text-background' : count === 0 ? empty : idle
      }`}
    >
      {label} {count}
    </Link>
  )
}
