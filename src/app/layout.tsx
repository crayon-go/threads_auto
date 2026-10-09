import type { Metadata } from 'next'
import { Fira_Code, Fira_Sans } from 'next/font/google'
import './globals.css'
import { AppShell } from '@/components/app-shell'
import { HeaderStatus } from '@/components/header-status'
import { ActionNoticeBanner, ActionNoticeProvider } from '@/components/action-notice'
import { getPendingCount } from '@/lib/services/queue'
import { mediaNavCounts, type MediaNavCounts } from '@/lib/services/media-counts'
import { backgroundActive, backgroundStatus, resumeBackgroundWork } from '@/lib/services/background-work'
import { LiveRefresh } from '@/components/live-refresh'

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
  const pendingCount = { posts: getPendingCount('post'), replies: getPendingCount('reply') }
  // 서버가 뒤에서 게시·초안을 처리하는 동안 화면을 몇 초마다 다시 그린다. 꺼졌다 켜져 멈춘 요청도 여기서 이어 간다
  let working = false
  let mediaCounts: MediaNavCounts | null = null
  try {
    mediaCounts = mediaNavCounts()
    resumeBackgroundWork()
    working = backgroundActive(backgroundStatus())
  } catch {
    // DB 초기화 전(최초 부팅)에도 레이아웃 렌더가 죽지 않게 한다
  }

  return (
    <html lang="ko" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className={`${firaSans.variable} ${firaCode.variable} antialiased`}>
        <ActionNoticeProvider>
          <AppShell pendingCount={pendingCount} mediaCounts={mediaCounts} headerStatus={<HeaderStatus />}>
            <LiveRefresh active={working} />
            <ActionNoticeBanner />
            {children}
          </AppShell>
        </ActionNoticeProvider>
      </body>
    </html>
  )
}
