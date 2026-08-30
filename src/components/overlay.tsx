'use client'

/**
 * 화면 전체를 덮는 모달 껍데기.
 *
 * **왜 포털인가**: `position: fixed` 는 조상 중에 transform 이 걸린 요소가 있으면
 * 화면(viewport)이 아니라 그 요소를 기준으로 자리를 잡는다. 셸의 `<main>` 에는
 * `.animate-in`(transform 을 다루는 애니메이션, fill-mode both)이 붙어 있어서, 카드
 * 안에서 그린 오버레이가 페이지 맨 위에 붙어 버렸다 — 아래로 스크롤한 상태에서 사진을
 * 누르면 미리보기가 보이지 않고, 위로 올라가야 나타났다. document.body 로 올려
 * 조상의 영향을 아예 받지 않게 한다.
 *
 * 배경 스크롤도 잠근다. 오버레이 뒤에서 페이지가 움직이면 닫았을 때 사용자가 보고
 * 있던 위치가 달라진다.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export function Overlay({
  label,
  onClose,
  className = 'bg-black/60',
  children,
}: {
  /** 스크린 리더용 이름 */
  label: string
  onClose: () => void
  /** 배경색·커서 등 추가 클래스 */
  className?: string
  children: ReactNode
}) {
  // 서버 렌더에는 document 가 없다 — 마운트 후에만 포털을 만든다
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = prev
    }
  }, [onClose])

  if (!mounted) return null

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onClick={onClose}
      className={`fixed inset-0 z-50 flex items-center justify-center p-3 ${className}`}
    >
      {children}
    </div>,
    document.body,
  )
}
