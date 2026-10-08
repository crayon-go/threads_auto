import {
  ArrowUpRight,
  BarChart3,
  Clock,
  LineChart as LineChartIcon,
  MessageSquare,
  MousePointerClick,
  Sparkles,
  TrendingUp,
} from 'lucide-react'
import {
  Alert,
  Badge,
  Card,
  CardTitle,
  EmptyState,
  PageHeader,
  Stat,
  Table,
  Td,
  Th,
} from '@/components/ui'
import { isMockMode } from '@/lib/env'
import { ANGLES } from '@/lib/services/content-generator'
import {
  anglePerformance,
  diff,
  hourPerformance,
  latestSnapshot,
  listSnapshots,
  snapshotBefore,
  topPosts,
  voicePerformance,
} from '@/lib/services/metrics-collector'
import { VOICES, type VoiceKey } from '@/lib/services/voice'
import { hasToken } from '@/lib/settings'
import { TZ, formatSeoul, parseDbTime, timeAgo, toIso } from '@/lib/time'
import { CompareChart, TrendChart, type ChartRow } from './charts'
import { stylePreferences, stylePreferencesBySituation } from '@/lib/services/writing-styles'
import { CollectButton } from './collect-button'

export const dynamic = 'force-dynamic'

/** 차트를 그릴 최소 점 개수. 이보다 적으면 선이 아니라 수치를 보여 주는 게 정직하다. */
const MIN_POINTS = 4

/** 숫자 셀 공통 클래스 — 자릿수가 흔들리지 않게 tabular-nums 를 쓴다. */
const NUM_CELL = 'tnum font-mono'

/** X축 라벨. 연도를 빼고 '8/7 21시' 형태로 줄여 눈금이 겹치지 않게 한다. */
function axisLabel(iso: string): string {
  const d = parseDbTime(iso)
  if (!d) return '-'
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: TZ,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    hour12: false,
  }).format(d)
}

/** 지난주 대비 증감 문구. 기준 스냅샷이 없으면 아무 말도 하지 않는다 (0으로 단정하지 않음). */
function delta(now: number | null, before: number | null): string | undefined {
  const d = diff(now, before)
  if (d === null) return undefined
  if (d === 0) return '지난주와 같음'
  return `지난주 대비 ${d > 0 ? '+' : ''}${d.toLocaleString('ko-KR')}`
}

function num(v: number | null | undefined): string {
  return typeof v === 'number' ? v.toLocaleString('ko-KR') : '—'
}

function round(v: number | null | undefined): string {
  return typeof v === 'number' ? Math.round(v).toLocaleString('ko-KR') : '—'
}

function angleLabel(angle: string | null): string {
  if (!angle) return '직접 작성'
  return ANGLES[angle as keyof typeof ANGLES]?.label ?? angle
}

function voiceLabel(voice: string | null): string {
  if (!voice) return '직접 작성'
  return VOICES[voice as VoiceKey]?.label ?? voice
}

export default function AnalyticsPage() {
  // 주제마다 스타일 5개 중 무엇을 골랐는지 — 사람의 취향 기록 (성과 지표와 별개)
  const styles = stylePreferences()
  const styleBySituation = stylePreferencesBySituation()
  const snapshots = listSnapshots()
  const latest = latestSnapshot()
  const canCallApi = hasToken() || isMockMode()

  // 7일 전 기준값. 정확히 그 시점의 스냅샷이 없으면(수집 실패·서버 정지) 그 이전 가장
  // 가까운 값을 기준으로 삼는다 — 증감을 아예 못 보여 주는 것보다 낫다.
  const weekAgo = snapshotBefore(toIso(new Date(Date.now() - 7 * 86_400_000)))

  const trend: ChartRow[] = snapshots.map((s) => ({
    label: axisLabel(s.taken_at),
    followers: s.followers_count,
    views: s.views,
    likes: s.likes,
    replies: s.replies,
  }))

  const angles = anglePerformance()
  const voices = voicePerformance()
  const top = topPosts(8)
  const hours = hourPerformance()

  // 평균 이상인 시간대만 진하게 칠한다 — 막대가 전부 같은 색이면 어디가 좋은지 안 보인다
  const hourAvg = hours.length
    ? hours.reduce((a, h) => a + (h.avgViews ?? 0), 0) / hours.length
    : 0
  const hourRows: ChartRow[] = hours
    .filter((h) => h.avgViews !== null)
    .map((h) => ({
      label: `${String(h.hour).padStart(2, '0')}시`,
      views: Math.round(h.avgViews!),
      good: (h.avgViews ?? 0) >= hourAvg ? 1 : 0,
    }))

  const topRows: ChartRow[] = top
    .filter((p) => p.views !== null)
    .map((p) => ({ label: `#${p.id}`, views: p.views }))

  return (
    <>
      <PageHeader
        title="분석"
        description="팔로워·조회수 추이와 어떤 글이 잘 먹혔는지 확인합니다."
        action={<CollectButton canCallApi={canCallApi} />}
      />

      <div className="flex flex-col gap-3">
        {!canCallApi ? (
          <Alert tone="warn" title="토큰이 없어 지표를 수집할 수 없습니다">
            설정에서 토큰을 등록하세요. 자동 수집은 스케줄러가 실행 중이고 API를 사용할 수 있을 때 6시간 주기로 시도합니다.
          </Alert>
        ) : null}

        {/* ── 요약 ── */}
        <section className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Stat
            label="팔로워"
            value={num(latest?.followers_count)}
            sub={delta(latest?.followers_count ?? null, weekAgo?.followers_count ?? null)}
            tone="accent"
          />
          <Stat
            label="누적 조회수"
            value={num(latest?.views)}
            sub={delta(latest?.views ?? null, weekAgo?.views ?? null)}
          />
          <Stat
            label="누적 좋아요"
            value={num(latest?.likes)}
            sub={delta(latest?.likes ?? null, weekAgo?.likes ?? null)}
          />
          <Stat label="링크 클릭" value={num(latest?.clicks)} sub="Threads API 제공 클릭 수 · 구매·수익과는 별개" />
        </section>

        {latest ? (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Clock size={13} aria-hidden />
            마지막 수집 {timeAgo(latest.taken_at)} ({formatSeoul(latest.taken_at)})
            <span aria-hidden>·</span>
            스냅샷 {snapshots.length}건
          </p>
        ) : null}

        {/* ── 추이 ── */}
        <Card as="section">
          <CardTitle icon={TrendingUp}>지표 추이</CardTitle>
          {trend.length < MIN_POINTS ? (
            <EmptyState
              icon={LineChartIcon}
              title="차트를 그리기에 데이터가 부족합니다"
              description={
                trend.length === 0
                  ? '스케줄러 실행 중에는 6시간 주기로 수집을 시도합니다. 수동으로 확인하려면 "지금 수집"을 누르세요.'
                  : `현재 스냅샷 ${trend.length}건. ${MIN_POINTS}건 이상 모이면 추이 차트를 표시합니다. 자동 수집에는 스케줄러 실행과 정상 API 연결이 필요합니다.`
              }
            />
          ) : (
            <div className="flex flex-col gap-4">
              <div>
                <p className="mb-1 text-xs font-semibold text-muted-foreground">팔로워</p>
                <TrendChart
                  data={trend}
                  unit="명"
                  series={[{ key: 'followers', name: '팔로워', color: 1 }]}
                />
              </div>
              <div>
                <p className="mb-1 text-xs font-semibold text-muted-foreground">누적 반응</p>
                <TrendChart
                  data={trend}
                  unit="건"
                  series={[
                    { key: 'views', name: '조회수', color: 2 },
                    { key: 'likes', name: '좋아요', color: 3, dash: '6 3' },
                    { key: 'replies', name: '답글', color: 4, dash: '2 3' },
                  ]}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                값이 없는 지표는 0으로 간주하지 않습니다. 수집 전체가 실패하면 스냅샷이 남지 않을 수 있으므로 마지막 수집 시각과 활동 로그도 확인하세요.
                조회수는 좋아요·답글보다 값이 훨씬 커서 아래쪽 두 선이 낮게 눌려 보일 수 있습니다.
              </p>
            </div>
          )}
        </Card>

        {/* ── 글의 결별 성과 ── */}
        <Card as="section">
          <CardTitle icon={Sparkles} action={<Badge tone="neutral">다음 글의 방향 결정용</Badge>}>
            글의 결별 성과
          </CardTitle>
          {angles.length === 0 ? (
            <EmptyState
              icon={Sparkles}
              title="아직 비교할 글이 없습니다"
              description="AI가 만든 글이 게시되고 지표가 수집되면 어떤 결이 잘 먹혔는지 여기서 비교합니다."
            />
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <Th>결</Th>
                    <Th align="right">글 수</Th>
                    <Th align="right">평균 조회수</Th>
                    <Th align="right">평균 좋아요</Th>
                    <Th align="right">평균 답글</Th>
                  </tr>
                </thead>
                <tbody>
                  {angles.map((a) => (
                    <tr key={a.angle}>
                      <Td>{angleLabel(a.angle)}</Td>
                      <Td align="right" className={NUM_CELL}>
                        {a.posts}
                      </Td>
                      <Td align="right" className={NUM_CELL}>
                        {round(a.avgViews)}
                      </Td>
                      <Td align="right" className={NUM_CELL}>
                        {round(a.avgLikes)}
                      </Td>
                      <Td align="right" className={NUM_CELL}>
                        {round(a.avgReplies)}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              <p className="mt-2 text-xs text-muted-foreground">
                글 수가 2~3건인 결의 평균은 아직 우연일 수 있습니다. 10건쯤 모인 뒤에 판단하세요.
              </p>
            </>
          )}
        </Card>

        {/* ── 말투별 성과 ── */}
        <Card as="section">
          <CardTitle icon={MessageSquare} action={<Badge tone="neutral">말투 결정용</Badge>}>
            말투별 성과
          </CardTitle>
          {voices.length === 0 ? (
            <EmptyState
              icon={MessageSquare}
              title="아직 비교할 글이 없습니다"
              description="말투를 기록하기 시작한 뒤에 게시된 글부터 집계됩니다. 어느 말투가 이 계정에 맞는지 숫자로 보입니다."
            />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>말투</Th>
                  <Th align="right">글 수</Th>
                  <Th align="right">평균 조회수</Th>
                  <Th align="right">평균 좋아요</Th>
                  <Th align="right">평균 답글</Th>
                </tr>
              </thead>
              <tbody>
                {voices.map((v) => (
                  <tr key={v.voice}>
                    <Td>{voiceLabel(v.voice)}</Td>
                    <Td align="right" className={NUM_CELL}>
                      {v.posts}
                    </Td>
                    <Td align="right" className={NUM_CELL}>
                      {round(v.avgViews)}
                    </Td>
                    <Td align="right" className={NUM_CELL}>
                      {round(v.avgLikes)}
                    </Td>
                    <Td align="right" className={NUM_CELL}>
                      {round(v.avgReplies)}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        {/* ── 스타일 선호 ── */}
        <Card as="section">
          <CardTitle icon={Sparkles} action={<Badge tone="neutral">내가 고른 스타일</Badge>}>
            스타일 선호
          </CardTitle>
          {styles.length === 0 ? (
            <EmptyState
              icon={Sparkles}
              title="아직 고른 스타일이 없습니다"
              description="메시지 승인 큐에서 주제마다 스타일 하나를 승인하면 여기에 쌓입니다. 어떤 상황에서 어떤 스타일을 고르는지 보입니다."
            />
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <Th>스타일</Th>
                    <Th align="right">승인</Th>
                    <Th align="right">다른 스타일에 밀림</Th>
                    <Th align="right">삭제</Th>
                  </tr>
                </thead>
                <tbody>
                  {styles.map((st) => (
                    <tr key={st.styleId}>
                      <Td>
                        <span className="font-semibold">{st.name}</span>
                        {st.source === 'ai' ? <span className="ml-1.5 text-xs text-muted-foreground">(AI가 만든 스타일)</span> : null}
                        <span className="block text-xs text-muted-foreground">{st.description}</span>
                      </Td>
                      <Td align="right" className={NUM_CELL}>{st.chosen}</Td>
                      <Td align="right" className={NUM_CELL}>{st.notChosen}</Td>
                      <Td align="right" className={NUM_CELL}>{st.deleted}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {styleBySituation.length ? (
                <div className="mt-3">
                  <p className="mb-1 text-xs font-semibold text-muted-foreground">상황별로 고른 스타일</p>
                  <ul className="flex flex-col gap-0.5 text-xs">
                    {styleBySituation.map((r, i) => (
                      <li key={i}>
                        <span className="text-muted-foreground">{angleLabel(r.angle)} · {r.withMedia ? '사진 있음' : '글만'}</span> → {r.name} {r.chosen}번
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </Card>

        {/* ── 게시물 성과 ── */}
        <Card as="section">
          <CardTitle icon={BarChart3}>게시물 성과</CardTitle>
          {top.length === 0 ? (
            <EmptyState
              icon={BarChart3}
              title="수집된 게시물 지표가 없습니다"
              description="스케줄러 실행 중 6시간 주기로 최근 30일 게시물 중 최대 40개의 지표 수집을 시도합니다. 수동으로는 '지금 수집'을 사용하세요."
            />
          ) : (
            <>
              {topRows.length >= MIN_POINTS ? (
                <div className="mb-3">
                  <CompareChart data={topRows} valueKey="views" name="조회수" unit="회" color={2} />
                </div>
              ) : null}
              <Table>
                <thead>
                  <tr>
                    <Th>글</Th>
                    <Th className="hidden md:table-cell">결</Th>
                    <Th align="right">조회수</Th>
                    <Th align="right">좋아요</Th>
                    <Th align="right">답글</Th>
                    <Th>게시</Th>
                  </tr>
                </thead>
                <tbody>
                  {top.map((p) => (
                    <tr key={p.id}>
                      <Td>
                        <span className="line-clamp-2 max-w-[26rem]">
                          {p.text.trim() || '(본문 없음)'}
                        </span>
                      </Td>
                      <Td className="hidden md:table-cell">{angleLabel(p.angle)}</Td>
                      <Td align="right" className={NUM_CELL}>
                        {num(p.views)}
                      </Td>
                      <Td align="right" className={NUM_CELL}>
                        {num(p.likes)}
                      </Td>
                      <Td align="right" className={NUM_CELL}>
                        {num(p.replies)}
                      </Td>
                      <Td>
                        {p.permalink ? (
                          <a
                            href={p.permalink}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap text-accent hover:underline"
                          >
                            {formatSeoul(p.published_at)}
                            <ArrowUpRight size={12} aria-hidden />
                          </a>
                        ) : (
                          <span className="whitespace-nowrap">{formatSeoul(p.published_at)}</span>
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </>
          )}
        </Card>

        {/* ── 시간대별 반응 ── */}
        <Card as="section">
          <CardTitle icon={Clock}>게시 시각대별 반응</CardTitle>
          {hourRows.length < MIN_POINTS ? (
            <EmptyState
              icon={Clock}
              title="시간대를 비교하기에 글이 적습니다"
              description={`서로 다른 시각에 게시된 글이 ${MIN_POINTS}개 시간대 이상 모이면 어느 시간대가 잘 먹혔는지 비교합니다. 현재 ${hourRows.length}개 시간대.`}
            />
          ) : (
            <>
              <CompareChart
                data={hourRows}
                valueKey="views"
                name="평균 조회수"
                unit="회"
                color={1}
                highlightKey="good"
              />
              <p className="mt-2 text-xs text-muted-foreground">
                진한 막대가 전체 평균 이상인 시간대입니다. 설정에서 활동 시간대를 좁히면 자동 게시가
                이 구간에 몰립니다.
              </p>
            </>
          )}
        </Card>

        {/* ── 링크 클릭 안내 ── */}
        {latest && latest.clicks === null ? (
          <Alert tone="info" icon={MousePointerClick} title="링크 클릭 데이터가 아직 없습니다">
            API가 클릭 수를 반환하지 않아 표시할 값이 없습니다. 클릭이 0회라는 뜻은 아니며,
            이 지표만으로 특정 링크의 구매·수익을 확인할 수는 없습니다.
          </Alert>
        ) : null}
      </div>
    </>
  )
}
