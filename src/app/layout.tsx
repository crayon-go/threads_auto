import type { Metadata } from 'next'
import { Fira_Code, Fira_Sans } from 'next/font/google'
import './globals.css'
import { AppShell } from '@/components/app-shell'
import { HeaderStatus } from '@/components/header-status'
import { ActionNoticeBanner, ActionNoticeProvider } from '@/components/action-notice'
import { getQueueCount } from '@/lib/services/queue'
import { mediaNavCounts, type MediaNavCounts } from '@/lib/services/media-counts'
import { backgroundActive, backgroundStatus, resumeBackgroundWork } from '@/lib/services/background-work'
import { LiveRefresh } from '@/components/live-refresh'
import { DashboardStatusProvider } from '@/components/dashboard-status'
import { DashboardRefreshProvider } from '@/components/dashboard-refresh'
import { dashboardRevision } from '@/lib/services/dashboard-status'
import { signMediaPath } from '@/lib/clients/media-host'
import { menuWorkStatus } from '@/lib/services/menu-work-status'
import { MenuWorkProvider } from '@/components/menu-work'

const firaSans = Fira_Sans({
  variable: '--font-fira-sans',
  subsets: ['latin'],
  weight: ['300', '400', '500', '600', '700'],
  display: 'swap',
})

const firaCode = Fira_Code({
  variable: '--font-fira-code',
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  display: 'swap',
})

export const metadata: Metadata = {
  title: 'Threads Auto — 자동화 대시보드',
  description: '페르소나 기반 Threads 게시물 자동 생성·게시·소통 관리 도구',
}

// 저장된 테마를 첫 페인트 전에 적용해 화면 깜빡임을 막는다.
const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem('threads-auto-theme');if(t==='dark'||(!t&&window.matchMedia('(prefers-color-scheme: dark)').matches)){document.documentElement.classList.add('dark')}}catch(e){}})()`

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const pendingCount = { posts: getQueueCount('post'), replies: getQueueCount('reply') }
  // 게시·초안 처리 중에는 변경을 감지해 화면을 갱신한다. 꺼졌다 켜져 멈춘 요청도 여기서 이어 간다
  let working = false
  let mediaCounts: MediaNavCounts | null = null
  try {
    mediaCounts = mediaNavCounts()
    resumeBackgroundWork()
    working = backgroundActive(backgroundStatus())
  } catch {
    // DB 초기화 전(최초 부팅)에도 레이아웃 렌더가 죽지 않게 한다
  }
  const revision = dashboardRevision()
  const expires = Math.ceil((Date.now() / 1000 + 12 * 3600) / 3600) * 3600
  const statusUrl = `/api/dashboard/status?e=${expires}&s=${signMediaPath('dashboard-status', expires)}`

  return (
    <html lang="ko" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className={`${firaSans.variable} ${firaCode.variable} antialiased`}>
        <ActionNoticeProvider>
          <DashboardRefreshProvider>
            <DashboardStatusProvider url={statusUrl}>
              <MenuWorkProvider initial={menuWorkStatus()}>
                <AppShell pendingCount={pendingCount} mediaCounts={mediaCounts} headerStatus={<HeaderStatus />}>
                  <LiveRefresh active={working} revision={revision} />
                  <ActionNoticeBanner />
                  {children}
                </AppShell>
              </MenuWorkProvider>
            </DashboardStatusProvider>
          </DashboardRefreshProvider>
        </ActionNoticeProvider>
      </body>
    </html>
  )
}
