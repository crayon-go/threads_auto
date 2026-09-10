'use client'

/**
 * 발굴 키워드 편집. 키워드 소통 화면 안에 있다 — 설정 화면으로 보내면 "왜 여기서 못
 * 하지" 가 된다 (실제로 나온 불만이다).
 *
 * 한 개 넣고 Enter, 칩의 × 로 빼고, 바뀔 때마다 바로 저장한다. 저장 버튼을 두지 않는
 * 이유: 목록은 짧고(최대 20개) 한 번에 하나씩 다듬는 값이라 "저장을 잊었다" 가 더 흔한
 * 실수다.
 */
import { useState, useTransition } from 'react'
import { Plus, Tag, X } from 'lucide-react'
import { Alert, Card, CardTitle } from '@/components/ui'
import { Button } from '@/components/button'
import { Input } from '@/components/form'
import { saveKeywords, type ActionResult } from './actions'

export const MAX_KEYWORDS = 20

export function KeywordForm({ keywords: initial }: { keywords: string[] }) {
  const [keywords, setKeywords] = useState(initial)
  const [draft, setDraft] = useState('')
  const [result, setResult] = useState<ActionResult | null>(null)
  const [pending, start] = useTransition()

  function commit(next: string[]) {
    setKeywords(next)
    start(async () => setResult(await saveKeywords(next)))
  }

  function add() {
    // 콤마·줄바꿈으로 여러 개를 붙여 넣어도 받아 준다
    const parts = draft
      .split(/[\n,]/)
      .map((k) => k.trim())
      .filter(Boolean)
    if (parts.length === 0) return
    const next = [...keywords]
    for (const k of parts) if (!next.includes(k) && next.length < MAX_KEYWORDS) next.push(k)
    setDraft('')
    if (next.length !== keywords.length) commit(next)
  }

  const full = keywords.length >= MAX_KEYWORDS

  return (
    <Card as="section">
      <CardTitle icon={Tag} action={<span className="tnum text-xs text-muted-foreground">{keywords.length}/{MAX_KEYWORDS}</span>}>
        발굴 키워드
      </CardTitle>

      <p className="mb-2 text-[15px] text-muted-foreground">
        이 단어로 다른 사람의 글을 찾아 답글을 걸 후보를 모읍니다. 페르소나가 실제로 관심 있을
        주제로 — 예: 러닝, 홈트, 식단. 심사 승인 전에도 등록해 두면 승인 즉시 하루 2회 자동으로
        모으기 시작합니다.
      </p>

      {keywords.length > 0 ? (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="등록된 키워드">
          {keywords.map((k) => (
            <li
              key={k}
              className="inline-flex h-[30px] items-center gap-1 rounded-full border border-border bg-muted pr-1 pl-2.5 text-[13px] font-medium"
            >
              {k}
              <button
                type="button"
                aria-label={`${k} 삭제`}
                title="삭제"
                disabled={pending}
                onClick={() => commit(keywords.filter((x) => x !== k))}
                className="inline-flex h-[22px] w-[22px] cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed"
              >
                <X size={13} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <form
        className="flex gap-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          add()
        }}
      >
        <Input
          aria-label="새 키워드"
          value={draft}
          maxLength={50}
          disabled={full}
          placeholder={full ? `최대 ${MAX_KEYWORDS}개입니다 — 하나를 지우고 넣으세요` : '키워드 입력 후 Enter (콤마로 여러 개)'}
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button type="submit" icon={Plus} loading={pending} disabled={full || draft.trim() === ''}>
          추가
        </Button>
      </form>

      {result && !result.ok ? (
        <div className="mt-2">
          <Alert tone="danger">{result.message}</Alert>
        </div>
      ) : null}
    </Card>
  )
}
