'use client'

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

/**
 * 분석 차트.
 *
 * 왜 클라이언트 컴포넌트인가: Recharts 는 DOM 측정으로 크기를 잡으므로 서버 렌더가 불가능하다.
 * 대신 **데이터 가공은 전부 서버에서 끝내고** 여기로는 그릴 값만 넘긴다 — 날짜 포맷·집계 코드가
 * 브라우저 번들에 들어가지 않게.
 *
 * 디자인 시스템 규칙을 코드로 지키는 부분
 * - 시리즈는 **색 + 선 스타일(실선/파선/점선)을 함께** 써서 구분한다. 색맹 사용자와 흑백
 *   출력에서도 어느 선이 무엇인지 구분돼야 한다.
 * - 빠진 값은 0 이 아니라 **끊긴 선(gap)** 으로 그린다 (`connectNulls={false}`). 수집이 실패한
 *   구간을 0 으로 이으면 "조회수가 0으로 떨어졌다" 로 잘못 읽힌다.
 * - 색은 하드코딩하지 않고 `var(--chart-N)` 를 쓴다 → 다크 모드에서 자동으로 밝은 색이 된다.
 */

/** 축 눈금용 짧은 숫자. 만 단위를 넘으면 자릿수를 줄여 축이 겹치지 않게 한다. */
function compact(n: number): string {
  if (Math.abs(n) >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}만`
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}천`
  return String(n)
}

function full(n: number): string {
  return n.toLocaleString('ko-KR')
}

const AXIS = {
  stroke: 'var(--c-border)',
  tick: { fill: 'var(--c-muted-foreground)', fontSize: 13 },
}

/** 툴팁·범례는 카드 배경과 구분돼야 하므로 팝오버 토큰을 쓴다. */
const TOOLTIP_STYLE = {
  backgroundColor: 'var(--c-card)',
  border: '1px solid var(--c-border)',
  borderRadius: 'var(--radius-md)',
  fontSize: 14,
  color: 'var(--c-foreground)',
  boxShadow: 'var(--shadow-md)',
}

export type SeriesDef = {
  /** 데이터 객체의 키 */
  key: string
  /** 범례·툴팁에 보일 한국어 이름 */
  name: string
  /** --chart-1 ~ --chart-4 */
  color: 1 | 2 | 3 | 4
  /** SVG dasharray. 색만으로 구분하지 않기 위해 두 번째 시리즈부터 반드시 넣는다 */
  dash?: string
}

export type ChartRow = Record<string, string | number | null>

/**
 * 시계열 꺾은선.
 *
 * `unit` 은 Y축 라벨로 들어간다 — 축에 단위가 없으면 숫자의 의미를 알 수 없다.
 */
export function TrendChart({
  data,
  series,
  unit,
  height = 240,
}: {
  data: ChartRow[]
  series: SeriesDef[]
  unit: string
  height?: number
}) {
  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 0 }} accessibilityLayer>
          <CartesianGrid stroke="var(--c-border)" strokeDasharray="2 4" vertical={false} />
          <XAxis
            dataKey="label"
            stroke={AXIS.stroke}
            tick={AXIS.tick}
            tickMargin={6}
            minTickGap={24}
          />
          <YAxis
            stroke={AXIS.stroke}
            tick={AXIS.tick}
            tickFormatter={compact}
            width={48}
            label={{
              value: unit,
              angle: -90,
              position: 'insideLeft',
              style: { fill: 'var(--c-muted-foreground)', fontSize: 13 },
            }}
          />
          <Tooltip
            contentStyle={TOOLTIP_STYLE}
            labelStyle={{ color: 'var(--c-muted-foreground)', marginBottom: 2 }}
            formatter={(v) => (typeof v === 'number' ? full(v) : '수집 안 됨')}
          />
          <Legend
            wrapperStyle={{ fontSize: 14, color: 'var(--c-muted-foreground)', paddingTop: 4 }}
          />
          {series.map((s) => (
            <Line
              key={s.key}
              type="monotone"
              dataKey={s.key}
              name={s.name}
              stroke={`var(--chart-${s.color})`}
              strokeWidth={2}
              strokeDasharray={s.dash}
              dot={{ r: 2 }}
              activeDot={{ r: 4 }}
              // 수집이 실패한 구간은 이어붙이지 않고 끊는다
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

/**
 * 비교 막대.
 *
 * 게시물 성과·시간대별 반응처럼 **순서가 아니라 크기를 비교**하는 값에만 쓴다.
 * 단일 계열이므로 색은 하나로 고정하고, 값이 없는 항목은 애초에 서버에서 제외한다.
 */
export function CompareChart({
  data,
  valueKey,
  name,
  unit,
  color = 2,
  height = 240,
  highlightKey,
}: {
  data: ChartRow[]
  valueKey: string
  name: string
  unit: string
  color?: 1 | 2 | 3 | 4
  height?: number
  /** true 인 항목을 강조색으로 칠할 플래그 키 (예: 평균 이상인 시간대) */
  highlightKey?: string
}) {
  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 0 }} accessibilityLayer>
          <CartesianGrid stroke="var(--c-border)" strokeDasharray="2 4" vertical={false} />
          <XAxis dataKey="label" stroke={AXIS.stroke} tick={AXIS.tick} tickMargin={6} />
          <YAxis
            stroke={AXIS.stroke}
            tick={AXIS.tick}
            tickFormatter={compact}
            width={48}
            label={{
              value: unit,
              angle: -90,
              position: 'insideLeft',
              style: { fill: 'var(--c-muted-foreground)', fontSize: 13 },
            }}
          />
          <Tooltip
            contentStyle={TOOLTIP_STYLE}
            labelStyle={{ color: 'var(--c-muted-foreground)', marginBottom: 2 }}
            cursor={{ fill: 'var(--c-muted)' }}
            formatter={(v) => (typeof v === 'number' ? full(v) : '—')}
          />
          <Legend
            wrapperStyle={{ fontSize: 14, color: 'var(--c-muted-foreground)', paddingTop: 4 }}
          />
          <Bar
            dataKey={valueKey}
            name={name}
            fill={`var(--chart-${color})`}
            radius={[3, 3, 0, 0]}
            isAnimationActive={false}
          >
            {highlightKey
              ? data.map((row, i) => (
                  <Cell
                    key={i}
                    fill={row[highlightKey] ? `var(--chart-${color})` : 'var(--c-border)'}
                  />
                ))
              : null}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}
