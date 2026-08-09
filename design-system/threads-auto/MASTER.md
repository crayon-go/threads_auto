# Design System Master File

> **LOGIC:** 특정 페이지를 만들 때는 먼저 `design-system/threads-auto/pages/[page-name].md`를 확인한다.
> 그 파일이 있으면 이 Master 파일을 **override** 한다. 없으면 아래 규칙을 그대로 따른다.

---

**Project:** Threads Auto
**Generated:** 2026-08-07 (ui-ux-pro-max 2.11.0)
**Category:** RPA / Automation Dashboard
**Design Dials:** Variance 4/10 (Balanced / Modern) | Motion 3/10 (Subtle) | Density 8/10 (Dense / Dashboard)

### 자동 생성 결과에서 의도적으로 벗어난 부분

`--design-system` 1차 결과는 스타일을 **Dark Mode (OLED)** 로 매칭했으나, 이 프로젝트는 **라이트 모드 기준 + 다크 토글**로 확정됐다. 그래서 아래 항목만 스킬을 재조회해 교체했다.

| 항목 | 1차 자동 결과 | 채택안 | 근거 |
|---|---|---|---|
| 스타일 | Dark Mode (OLED) — Light ✗ | **Data-Dense Dashboard** (`--domain style`) | Light ✓ Full / WCAG AA / Recharts 9-10, 밀도 8과 정합 |
| 팔레트 | Financial Dashboard (bg `#020617`) | **Calendar & Scheduling App** (`--domain color`) | 라이트 배경(`#F8FAFC`) + 예약/스케줄 도메인 일치 |
| 상태 색 | (없음) | Executive Dashboard의 `--status-*` | traffic-light 상태 표기 |
| 페이지 패턴 | Real-Time / Operations Landing | **사용 안 함** | 내부 운영 도구이므로 랜딩 섹션 순서가 무의미 |
| 모션 | GSAP ScrollReveal | **CSS transition만** | GSAP 의존성 추가 없이 Motion 3(subtle) 달성 |

타이포(Fira Sans/Fira Code), 스페이싱(밀도 8), 금지 패턴, 체크리스트는 자동 결과를 그대로 유지한다.

---

## Global Rules

### Color Palette — Light (기본)

| Role | Hex | CSS Variable |
|------|-----|--------------|
| Primary | `#2563EB` | `--color-primary` |
| On Primary | `#FFFFFF` | `--color-on-primary` |
| Secondary | `#3B82F6` | `--color-secondary` |
| Accent/CTA | `#059669` | `--color-accent` |
| On Accent | `#FFFFFF` | `--color-on-accent` |
| Background | `#F8FAFC` | `--color-background` |
| Foreground | `#0F172A` | `--color-foreground` |
| Card | `#FFFFFF` | `--color-card` |
| Card Foreground | `#0F172A` | `--color-card-foreground` |
| Muted | `#F1F5FD` | `--color-muted` |
| Muted Foreground | `#64748B` | `--color-muted-foreground` |
| Border | `#E4ECFC` | `--color-border` |
| Destructive | `#DC2626` | `--color-destructive` |
| On Destructive | `#FFFFFF` | `--color-on-destructive` |
| Ring | `#2563EB` | `--color-ring` |

**Color Notes:** Calendar blue + event green — 예약 기반 자동화 도구에 맞는 조합.

### Color Palette — Dark (토글)

| Role | Hex |
|------|-----|
| Primary | `#60A5FA` |
| On Primary | `#0F172A` |
| Secondary | `#3B82F6` |
| Accent | `#34D399` |
| On Accent | `#052E1B` |
| Background | `#0B1120` |
| Foreground | `#E2E8F0` |
| Card | `#131C2E` |
| Card Foreground | `#E2E8F0` |
| Muted | `#1B2438` |
| Muted Foreground | `#94A3B8` |
| Border | `#26314A` |
| Destructive | `#F87171` |
| Ring | `#60A5FA` |

다크 모드 대비 규칙: 순수 검정(`#000`) 배경 금지, 본문 대비 4.5:1 이상, 다크에서 채도 높은 원색 대신 400단계 톤을 쓴다.

### 상태 색 토큰 (핵심)

게시물/답글 상태는 이 도구의 정보 구조 그 자체다. **색만으로 구분하지 않고 항상 아이콘 + 라벨을 동반**한다.

| 상태 | 라이트 | 다크 | Lucide 아이콘 | 라벨 |
|---|---|---|---|---|
| `draft` | `#64748B` | `#94A3B8` | `FileText` | 초안 |
| `pending` | `#F59E0B` | `#FBBF24` | `Clock` | 승인 대기 |
| `approved` | `#2563EB` | `#60A5FA` | `CheckCheck` | 승인됨 |
| `publishing` | `#2563EB` + pulse | `#60A5FA` + pulse | `Loader` | 게시 중 |
| `published` | `#22C55E` | `#4ADE80` | `CheckCircle2` | 게시됨 |
| `failed` | `#EF4444` | `#F87171` | `XCircle` | 실패 |
| `rejected` | `#64748B` | `#94A3B8` | `Ban` | 거절 |

CSS 변수: `--status-draft`, `--status-pending`, `--status-approved`, `--status-publishing`, `--status-published`, `--status-failed`, `--status-rejected`

### Typography

- **Body Font:** Fira Sans (300/400/500/600/700)
- **Mono Font:** Fira Code (400/500/600) — 숫자, 지표, 게시물 ID, 토큰, 퍼머링크
- **Mood:** dashboard, data, analytics, technical, precise
- **로딩 방식:** `next/font/google`로 self-host (외부 `@import` 금지 — CLS/차단 리소스 방지)
- 본문 최소 14px, 조밀한 표/메타 정보는 12px까지 허용, line-height 1.5
- 지표 숫자는 `font-variant-numeric: tabular-nums` 로 자리수 흔들림 방지

### Spacing Variables

*Density: 8/10 — Dense / Dashboard*

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `2px` | Tight gaps |
| `--space-sm` | `4px` | Icon gaps, inline spacing |
| `--space-md` | `8px` | Standard padding, grid gap |
| `--space-lg` | `12px` | Card padding |
| `--space-xl` | `16px` | Large gaps |
| `--space-2xl` | `24px` | Section margins |
| `--space-3xl` | `32px` | Page padding |

레이아웃 상수 (Data-Dense Dashboard 권고): `--sidebar-width: 240px`, `--header-height: 56px`, `--table-row-height: 36px`, `--card-min-width: 280px`

### Radius / Shadow

| Token | Value |
|-------|-------|
| `--radius-sm` | `6px` |
| `--radius-md` | `8px` (기본 — 버튼/입력) |
| `--radius-lg` | `12px` (카드) |
| `--shadow-sm` | `0 1px 2px rgba(15,23,42,0.06)` |
| `--shadow-md` | `0 4px 6px rgba(15,23,42,0.08)` |
| `--shadow-lg` | `0 10px 15px rgba(15,23,42,0.10)` |

라이트 모드는 그림자로 위계를 만들고, 다크 모드는 그림자 대신 `--color-border`로 위계를 만든다.

---

## Component Specs

모든 값은 위 CSS 변수를 참조한다. **컴포넌트에 raw hex를 쓰지 않는다.**

### Buttons

```css
.btn-primary {
  background: var(--color-accent);        /* 실행 = 초록 */
  color: var(--color-on-accent);
  padding: 8px 14px;                       /* 밀도 8 */
  min-height: 36px;                        /* 데스크톱 조밀 UI */
  border-radius: var(--radius-md);
  font-weight: 600;
  transition: background-color 180ms ease, box-shadow 180ms ease;
  cursor: pointer;
}
.btn-primary:hover { background: color-mix(in srgb, var(--color-accent) 88%, black); }
.btn-primary:focus-visible { outline: 2px solid var(--color-ring); outline-offset: 2px; }

.btn-secondary {
  background: var(--color-card);
  color: var(--color-foreground);
  border: 1px solid var(--color-border);
  /* 나머지는 .btn-primary와 동일 */
}
.btn-destructive { background: var(--color-destructive); color: var(--color-on-destructive); }
```

- **터치 타깃**: 모바일(<768px)에서는 모든 버튼 `min-height: 44px`, 아이콘 버튼은 44×44px
- 아이콘 전용 버튼에는 반드시 `aria-label`

### Cards

```css
.card {
  background: var(--color-card);
  color: var(--color-card-foreground);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-lg);               /* 12px */
  box-shadow: var(--shadow-sm);
}
```
- 카드 전체가 클릭 대상일 때만 `cursor: pointer` + hover 시 `box-shadow: var(--shadow-md)`
- **hover에 transform 금지** (레이아웃 흔들림 — 밀도 높은 그리드에서 특히 나쁨)

### Inputs

```css
.input {
  padding: 8px 10px;
  min-height: 36px;
  background: var(--color-card);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: 14px;
  transition: border-color 180ms ease, box-shadow 180ms ease;
}
.input:focus-visible {
  border-color: var(--color-ring);
  outline: none;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-ring) 20%, transparent);
}
.input[aria-invalid='true'] { border-color: var(--color-destructive); }
```
- **라벨은 항상 보이게** (placeholder를 라벨로 쓰지 않는다)
- 에러 메시지는 해당 필드 바로 아래, 헬퍼 텍스트는 `--color-muted-foreground`
- 500자 제한 텍스트영역은 실시간 카운터, 450자 초과 시 `--status-pending`, 500자 초과 시 `--color-destructive`

### Tables (조밀 목록)

```css
.table { width: 100%; font-size: 13px; border-collapse: separate; border-spacing: 0; }
.table thead th {
  position: sticky; top: 0; z-index: 1;
  background: var(--color-muted);
  height: 32px; text-align: left; font-weight: 600;
  color: var(--color-muted-foreground);
}
.table tbody tr { height: var(--table-row-height); }
.table tbody tr:hover { background: var(--color-muted); }
.table td { border-bottom: 1px solid var(--color-border); padding: 0 var(--space-md); }
```
- 숫자 열은 우측 정렬 + `tabular-nums`
- 빈 상태는 빈 표가 아니라 안내 문구 + 다음 행동 버튼

### Status Badge

```css
.badge {
  display: inline-flex; align-items: center; gap: var(--space-sm);
  height: 22px; padding: 0 8px;
  border-radius: 999px; font-size: 12px; font-weight: 500;
  background: color-mix(in srgb, var(--status-color) 12%, transparent);
  color: var(--status-color);
  border: 1px solid color-mix(in srgb, var(--status-color) 30%, transparent);
}
```
아이콘(12px) + 한글 라벨을 항상 포함한다.

### Modals

```css
.modal-overlay { background: rgba(15,23,42,0.45); backdrop-filter: blur(2px); }
.modal {
  background: var(--color-card);
  border-radius: var(--radius-lg);
  padding: var(--space-2xl);
  box-shadow: var(--shadow-lg);
  max-width: 560px; width: calc(100% - 32px);
}
```
- 열릴 때 첫 인터랙티브 요소로 포커스 이동, `Esc`로 닫기, 포커스 트랩, 닫으면 트리거로 포커스 복귀

---

## Style Guidelines

**Style:** Data-Dense Dashboard (Light ✓ Full / Dark ✓ Full / WCAG AA)

**Keywords:** 다중 위젯, 데이터 표, KPI 카드, 최소 패딩, 그리드 레이아웃, 정보 밀도 최대화

**Key Effects:** hover 툴팁, 행 하이라이트, 정렬/필터 전환, 스켈레톤 로딩

**레이아웃**: 좌측 고정 사이드바(240px) + 상단 헤더(56px) + 12컬럼 그리드(gap 8px). 사이드바는 <1024px에서 아이콘만, <768px에서 드로어.

---

## Motion (Subtle — 3/10)

GSAP을 도입하지 않는다. CSS transition만 사용한다.

- 상태 전환 150~200ms, 진입 애니메이션 250~300ms, `ease-out`
- 진입은 `opacity` + `translateY(8px)` 페이드까지만 (슬라이드처럼 보이면 과함)
- `publishing` 상태 배지만 `pulse` — 진행 중임을 알리는 유일한 지속 모션
- `width`/`height`/`top`/`left` 애니메이션 금지 → `transform`/`opacity`만
- `prefers-reduced-motion: reduce`에서 모든 transition/animation 제거

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
}
```

---

## Charts (Recharts)

- 팔로워/조회수 시계열 → **Line Chart**, 시리즈는 색 + 선 스타일(실선/파선) 병행 (색만으로 구분 금지)
- 게시물 성과 비교 → Bar Chart, 요일×시간대 반응 → Heatmap 대체로 Bar 그룹
- 데이터 4개 미만이면 차트 대신 stat 카드로 표시
- 범례·툴팁 필수, 축 단위 표기, 값 없음은 0이 아니라 gap으로 표현
- 차트 색: `--chart-1: #2563EB`, `--chart-2: #059669`, `--chart-3: #F59E0B`, `--chart-4: #7C3AED`

---

## Icons

**Lucide React**만 사용. 이모지를 아이콘으로 쓰지 않는다. 기본 16px(조밀 UI) / 20px(사이드바) / `stroke-width: 2`.

네비게이션 아이콘: 홈 `LayoutDashboard` · 승인 큐 `Inbox` · 게시물 `FileText` · 답글 `MessageCircle` · 키워드 `Search` · 미디어 `Images` · 분석 `BarChart3` · 설정 `Settings`

---

## Anti-Patterns (Do NOT Use)

- ❌ **컴포넌트에 raw hex** — 반드시 시맨틱 토큰 경유
- ❌ **이모지를 아이콘으로** — Lucide SVG 사용
- ❌ **`cursor: pointer` 누락** — 클릭 가능한 모든 요소에 지정
- ❌ **레이아웃을 흔드는 hover** — scale/translate로 인접 요소 밀지 않기
- ❌ **저대비 텍스트** — 본문 4.5:1, 큰 텍스트 3:1 이상. 회색 위 회색 금지
- ❌ **즉각 상태 변화(0ms)** — 150~300ms transition
- ❌ **포커스 링 제거** — `outline: none`만 쓰고 대체 스타일 없이 두지 않기
- ❌ **색만으로 상태 전달** — 아이콘 + 라벨 동반
- ❌ **placeholder를 라벨로 사용**
- ❌ **가로 스크롤** (표는 컨테이너 내부에서만 `overflow-x: auto`)
- ❌ **느린 렌더링** — 긴 목록은 페이지네이션, 이미지는 `next/image` + 크기 예약(CLS < 0.1)

---

## Pre-Delivery Checklist

- [ ] 아이콘은 전부 Lucide, 이모지 아이콘 없음
- [ ] 클릭 가능 요소에 `cursor-pointer`
- [ ] hover 전환 150~300ms
- [ ] 라이트/다크 모두 본문 대비 4.5:1
- [ ] 키보드 포커스 링 가시
- [ ] `prefers-reduced-motion` 준수
- [ ] 반응형 375 / 768 / 1024 / 1440px 확인
- [ ] 모바일 터치 타깃 44×44px
- [ ] 고정 헤더/사이드바에 콘텐츠 가림 없음
- [ ] 모바일 가로 스크롤 없음
- [ ] 이미지 크기 예약으로 CLS 방지
- [ ] 모든 상태 표기에 아이콘 + 한글 라벨
