'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState, type ReactNode } from 'react'
import {
  BarChart3,
  FileText,
  Images,
  Inbox,
  LayoutDashboard,
  Menu,
  MessageCircle,
  MessageSquareReply,
  MessageSquareText,
  ScrollText,
  Settings,
  ShoppingBag,
  UserRound,
  Wand2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { IconButton } from '@/components/button'
import { ThemeToggle } from '@/components/theme-toggle'
import type { MediaNavCounts } from '@/lib/services/media-counts'
import { useMenuWork } from './menu-work'

type NavItem = {
  href: string
  label: string
  icon: LucideIcon
  /**
   * 하위 메뉴. 해당 섹션에 들어가 있을 때만 펼친다 — 항상 보이면 사이드바가 길어지고,
   * 다른 화면을 보는 동안에는 쓸 일이 없다.
   *
   * `?view=` 로 구분하는 이유: 미디어의 하위 화면들은 같은 페이지의 필터라서 통계·업로드·
   * 검사 패널을 공유한다. 라우트를 쪼개면 그 공통 부분이 화면마다 갈라진다.
   */
  children?: { view?: string; href?: string; label: string; count?: keyof MediaNavCounts }[]
  /** 승인 대기 수를 옆에 띄운다 — 게시물과 답글은 큐가 따로라 수도 따로 센다 */
  badge?: keyof PendingCounts
  /** 사진 개수를 옆에 흐리게 띄운다 (할 일이 아니라 재고라 승인 대기 배지와 모양을 달리한다) */
  count?: keyof MediaNavCounts
}

export type PendingCounts = { posts: number; replies: number }

const NAV: NavItem[] = [
  { href: '/', label: '홈', icon: LayoutDashboard },
  { href: '/posts', label: '메시지', icon: FileText, children: [{ view: 'images', label: '사용한 이미지' }] },
  { href: '/queue', label: '메시지 승인 큐', icon: Inbox, badge: 'posts', children: [
    { href: '/queue/history', label: '생성 이력' }, { href: '/queue/feedback', label: '피드백 관리' },
  ] },
  // 쿠팡파트너스 상품글 — 일반글 사이에 올라가는 글을 따로 모아 본다 (승인은 메시지 승인 큐에서도 된다)
  { href: '/coupang', label: '쿠팡글', icon: ShoppingBag },
  // 내가 단 답글의 게시 현황. '메시지' 는 내가 올리는 글만 본다
  { href: '/my-replies', label: '내 답글', icon: MessageSquareText },
  { href: '/replies', label: '댓글 관리', icon: MessageCircle },
  { href: '/reply-queue', label: '답글 승인 큐', icon: MessageSquareReply, badge: 'replies' },
  {
    href: '/media',
    label: '미디어',
    icon: Images,
    count: 'total',
    // 인물 유무는 게시할 때 갈라 쓰는 기준이라 카테고리보다 한 단계 위에 둔다
    children: [
      { view: 'scene', label: '인물 없음', count: 'scene' },
      { view: 'person', label: '인물', count: 'person' },
      { view: 'blocked', label: '격리', count: 'blocked' },
      { view: 'aside', label: '보관한 사진', count: 'aside' },
      { view: 'archived', label: '삭제함', count: 'archived' },
    ],
  },
  { href: '/studio', label: '이미지 생성', icon: Wand2 },
  { href: '/analytics', label: '분석', icon: BarChart3 },
  { href: '/logs', label: '활동 로그', icon: ScrollText },
  // 페르소나·설정은 둘 다 "한 번 정해 두는 값" 이라 붙여 둔다
  { href: '/persona', label: '페르소나', icon: UserRound },
  { href: '/settings', label: '설정', icon: Settings },
]

function isActive(pathname: string, href: string) {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(href + '/')
}

/**
 * 사이드바 + 헤더를 함께 소유하는 셸. 모바일 드로어 열림 상태를 헤더의
 * 메뉴 버튼과 공유해야 하므로 둘을 한 컴포넌트에 둔다.
 * 서버에서 계산한 요소(headerStatus)는 prop 으로 받아 그대로 렌더한다.
 */
export function AppShell({
  pendingCount,
  mediaCounts,
  headerStatus,
  children,
}: {
  pendingCount: PendingCounts
  mediaCounts: MediaNavCounts | null
  headerStatus: ReactNode
  children: ReactNode
}) {
  const pathname = usePathname()
  const [open, setOpen] = useState(false)

  useEffect(() => setOpen(false), [pathname])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <>
      {/* 데스크톱 고정 사이드바 */}
      <aside
        className="fixed top-0 left-0 z-20 hidden h-dvh flex-col border-r border-border bg-card md:flex"
        style={{ width: 'var(--sidebar-width)' }}
      >
        <BrandHeader />
        <div className="flex-1 overflow-y-auto">
          <NavListWithView pathname={pathname} pendingCount={pendingCount} mediaCounts={mediaCounts} />
        </div>
      </aside>

      {/* 모바일 드로어 */}
      {open ? (
        <div className="fixed inset-0 z-40 md:hidden">
          <button
            aria-label="메뉴 닫기"
            onClick={() => setOpen(false)}
            className="absolute inset-0 cursor-pointer bg-[rgba(15,23,42,0.45)]"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="주요 메뉴"
            className="animate-in absolute top-0 left-0 h-dvh w-[260px] border-r border-border bg-card"
          >
            <div className="flex items-center justify-between border-b border-border pr-1">
              <BrandHeader />
              <IconButton icon={X} label="메뉴 닫기" onClick={() => setOpen(false)} />
            </div>
            <NavListWithView pathname={pathname} pendingCount={pendingCount} mediaCounts={mediaCounts} />
          </div>
        </div>
      ) : null}

      <div className="md:pl-[var(--sidebar-width)]">
        <header
          className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-card px-2 md:px-4"
          style={{ height: 'var(--header-height)' }}
        >
          <div className="md:hidden">
            <IconButton icon={Menu} label="메뉴 열기" onClick={() => setOpen(true)} />
          </div>
          {headerStatus}
          <div className="ml-auto">
            <ThemeToggle />
          </div>
        </header>
        <main className="animate-in mx-auto w-full max-w-[1440px] p-3 md:p-4">{children}</main>
      </div>
    </>
  )
}

/**
 * 하위 메뉴의 활성 표시는 `?view=` 를 봐야 정해진다. useSearchParams 는 정적 렌더에서
 * Suspense 를 요구하므로 이 조각만 떼어 감싼다 (지금 모든 페이지가 force-dynamic 이라
 * 실제로 지연되지는 않는다).
 */
function NavListWithView(props: { pathname: string; pendingCount: PendingCounts; mediaCounts: MediaNavCounts | null }) {
  return (
    <Suspense fallback={<NavList {...props} view="" />}>
      <NavListInner {...props} />
    </Suspense>
  )
}

function NavListInner(props: { pathname: string; pendingCount: PendingCounts; mediaCounts: MediaNavCounts | null }) {
  const view = useSearchParams().get('view') ?? ''
  return <NavList {...props} view={view} />
}

function NavList({
  pathname,
  pendingCount,
  mediaCounts,
  view,
}: {
  pathname: string
  pendingCount: PendingCounts
  mediaCounts: MediaNavCounts | null
  view: string
}) {
  const stock = (key?: keyof MediaNavCounts) =>
    key && mediaCounts ? <span className="tnum font-mono text-[13px] text-muted-foreground">{mediaCounts[key]}</span> : null
  const work = useMenuWork()
  return (
    <nav aria-label="주요 메뉴" className="flex flex-col gap-0.5 p-2">
      {NAV.map(({ href, label, icon: Icon, children, badge, count: countKey }) => {
        const active = isActive(pathname, href)
        const count = badge ? pendingCount[badge] : 0
        return (
          <div key={href} className="flex flex-col gap-0.5">
            <Link
              href={href}
              aria-current={active ? 'page' : undefined}
              className={`flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 text-[15px] font-medium transition-colors duration-[180ms] md:min-h-[36px] ${
                active
                  ? 'bg-muted text-primary'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              <Icon size={18} aria-hidden />
               <span className="min-w-0 flex-1">
                 <span>{label}</span>
                 {work[href] ? (
                   <span title={work[href]} aria-label={`작업 중: ${work[href]}`}
                     className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-primary">
                     <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                     작업 중
                   </span>
                 ) : null}
               </span>
              {count > 0 ? (
                <span
                  className="tnum inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 font-mono text-[13px] font-semibold"
                  style={{
                    background: 'color-mix(in srgb, var(--status-pending) 18%, transparent)',
                    color: 'var(--status-pending)',
                  }}
                >
                  {count}
                </span>
              ) : stock(countKey)}
            </Link>

            {active && children
              ? children.map((sub) => {
                  const on = sub.href ? pathname === sub.href : pathname === href && view === sub.view
                  return (
                    <Link
                      key={sub.href ?? sub.view}
                      href={sub.href ?? `${href}?view=${sub.view}`}
                      aria-current={on ? 'page' : undefined}
                      className={`ml-[30px] flex min-h-[36px] cursor-pointer items-center rounded-[var(--radius-md)] px-2.5 text-[15px] transition-colors duration-[180ms] md:min-h-[30px] md:text-sm ${
                        on
                          ? 'bg-muted font-semibold text-primary'
                          : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      <span className="flex-1">{sub.label}</span>
                      {stock(sub.count)}
                    </Link>
                  )
                })
              : null}
          </div>
        )
      })}
    </nav>
  )
}

function BrandHeader() {
  return (
    <div
      className="flex shrink-0 items-center gap-2 px-3"
      style={{ height: 'var(--header-height)' }}
    >
      <span
        className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] font-mono text-sm font-bold"
        style={{ background: 'var(--c-primary)', color: 'var(--c-on-primary)' }}
        aria-hidden
      >
        @
      </span>
      <span className="text-[15px] leading-tight font-semibold">
        Threads Auto
        <span className="block text-[13px] font-normal text-muted-foreground">자동화 대시보드</span>
      </span>
    </div>
  )
}
