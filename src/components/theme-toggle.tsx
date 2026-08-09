'use client'

import { useEffect, useState } from 'react'
import { Moon, Sun } from 'lucide-react'
import { IconButton } from '@/components/button'

const KEY = 'threads-auto-theme'

/**
 * 라이트 모드가 기본. 사용자가 명시적으로 토글한 값만 localStorage에 남기고,
 * 저장값이 없으면 OS 설정을 따른다. (초기 적용은 layout 의 인라인 스크립트가 담당)
 */
export function ThemeToggle() {
  const [dark, setDark] = useState(false)

  useEffect(() => {
    setDark(document.documentElement.classList.contains('dark'))
  }, [])

  function toggle() {
    const next = !dark
    setDark(next)
    document.documentElement.classList.toggle('dark', next)
    try {
      localStorage.setItem(KEY, next ? 'dark' : 'light')
    } catch {
      // 프라이빗 모드 등에서 실패할 수 있다 — 무시
    }
  }

  return (
    <IconButton
      icon={dark ? Sun : Moon}
      label={dark ? '라이트 모드로 전환' : '다크 모드로 전환'}
      onClick={toggle}
    />
  )
}
