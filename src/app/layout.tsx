import type { Metadata } from 'next'
import { Fira_Code, Fira_Sans } from 'next/font/google'
import './globals.css'
import { AppShell } from '@/components/app-shell'
import { HeaderStatus } from '@/components/header-status'
import { ActionNoticeBanner, ActionNoticeProvider } from '@/components/action-notice'
import { getPendingCount } from '@/lib/services/queue'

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

  return (
    <html lang="ko" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className={`${firaSans.variable} ${firaCode.variable} antialiased`}>
        <ActionNoticeProvider>
          <AppShell pendingCount={pendingCount} headerStatus={<HeaderStatus />}>
            <ActionNoticeBanner />
            {children}
          </AppShell>
        </ActionNoticeProvider>
      </body>
    </html>
  )
}
