'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState, type ReactNode } from 'react'
import {
  BarChart3,
  FileText,
  Images,
  Inbox,
  LayoutDashboard,
  Menu,
  MessageCircle,
  ScrollText,
  Search,
  Settings,
  UserRound,
  Wand2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { IconButton } from '@/components/button'
import { ThemeToggle } from '@/components/theme-toggle'

type NavItem = { href: string; label: string; icon: LucideIcon }

const NAV: NavItem[] = [
  { href: '/', label: '홈', icon: LayoutDashboard },
  { href: '/queue', label: '승인 큐', icon: Inbox },
  { href: '/posts', label: '게시물', icon: FileText },
  { href: '/replies', label: '답글 관리', icon: MessageCircle },
  { href: '/discover', label: '키워드 소통', icon: Search },
  { href: '/media', label: '미디어', icon: Images },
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
  headerStatus,
  children,
}: {
  pendingCount: number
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
          <NavList pathname={pathname} pendingCount={pendingCount} />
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
            <NavList pathname={pathname} pendingCount={pendingCount} />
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

function NavList({ pathname, pendingCount }: { pathname: string; pendingCount: number }) {
  return (
    <nav aria-label="주요 메뉴" className="flex flex-col gap-0.5 p-2">
      {NAV.map(({ href, label, icon: Icon }) => {
        const active = isActive(pathname, href)
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={`flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 text-[15px] font-medium transition-colors duration-[180ms] md:min-h-[36px] ${
              active
                ? 'bg-muted text-primary'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            <Icon size={18} aria-hidden />
            <span className="flex-1">{label}</span>
            {href === '/queue' && pendingCount > 0 ? (
              <span
                className="tnum inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 font-mono text-[13px] font-semibold"
                style={{
                  background: 'color-mix(in srgb, var(--status-pending) 18%, transparent)',
                  color: 'var(--status-pending)',
                }}
              >
                {pendingCount}
              </span>
            ) : null}
          </Link>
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
