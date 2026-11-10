import type { Metadata } from 'next'
import localFont from 'next/font/local'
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

/*
 * 글꼴은 프로젝트 안에 둔다 (src/app/fonts, SIL OFL). next/font/google 은 빌드 때 Google 에서 글꼴 주소를 받아 오는데,
 * 2026-11-10 Fira Code 주소가 '/l/font?kit=…&skey=…&v=…' 모양으로 바뀌자 Next 15.5 Turbopack 이
 * "next/font/google queries have exactly one entry" 로 빌드를 멈췄다. 받아 둔 같은 파일을 쓰면 네트워크와 무관하다.
 */
const firaSans = localFont({
  variable: '--font-fira-sans',
  display: 'swap',
  src: [
    { path: './fonts/fira-sans-300.woff2', weight: '300', style: 'normal' },
    { path: './fonts/fira-sans-400.woff2', weight: '400', style: 'normal' },
    { path: './fonts/fira-sans-500.woff2', weight: '500', style: 'normal' },
    { path: './fonts/fira-sans-600.woff2', weight: '600', style: 'normal' },
    { path: './fonts/fira-sans-700.woff2', weight: '700', style: 'normal' },
  ],
})

// Fira Code 는 굵기를 한 파일에 담은 가변 글꼴이다
const firaCode = localFont({
  variable: '--font-fira-code',
  display: 'swap',
  src: [{ path: './fonts/fira-code.woff2', weight: '300 700', style: 'normal' }],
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
