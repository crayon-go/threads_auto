import { MessageSquareText } from 'lucide-react'
import { Alert, Card, CardTitle, EmptyState, LinkButton, PageHeader } from '@/components/ui'
import { Field, Input, Select } from '@/components/form'
import { Button } from '@/components/button'
import { HistoryPager } from '@/components/history-pager'
import { activeWritingFeedback, listFeedback, writingFeedback } from '@/lib/services/post-feedback'
import { historyUrl, pageNumber, queryValue } from '@/lib/services/history-filters'
import { formatSeoul } from '@/lib/time'
import { FeedbackEntry } from './feedback-entry'

export const dynamic = 'force-dynamic'
type Query = Record<string, string | string[] | undefined>

export default async function FeedbackPage({ searchParams }: { searchParams: Promise<Query> }) {
  const params = await searchParams
  const scopeValue = queryValue(params.scope)
  const scope = scopeValue === 'topic' || scopeValue === 'expression' ? scopeValue : 'all'
  const q = queryValue(params.q).slice(0, 200)
  const postValue = queryValue(params.post)
  const postId = /^\d+$/.test(postValue) && Number.isSafeInteger(Number(postValue)) && Number(postValue) > 0 ? Number(postValue) : undefined
  const error = params.post !== undefined && !postId ? '올바른 글 번호가 필요합니다.' : undefined
  const list = !error ? listFeedback({ scope, q, postId, page: pageNumber(params.page) }) : null
  const applied = writingFeedback()
  const activeCount = activeWritingFeedback().length
  return <>
    <PageHeader title="피드백 관리" description="소재 선호를 취소하거나 글쓰기에 반영할 표현 의견을 수정합니다."
      action={<div className="flex flex-wrap gap-2"><LinkButton href="/queue">승인 큐</LinkButton><LinkButton href="/queue/history">생성 이력</LinkButton></div>} />
    <div className="flex flex-col gap-3">
      <Card as="section"><CardTitle>현재 본문에 반영되는 표현 의견</CardTitle>
        {applied.length ? <ul className="space-y-2 text-sm">{applied.map(line => <li key={line} className="border-l-2 border-primary pl-2">{line}</li>)}</ul>
          : <p className="text-sm text-muted-foreground">반영 중인 표현 피드백이 없습니다. 승인 큐에서 글에 의견을 남겨 주세요.</p>}
        <p className="mt-2 text-xs text-muted-foreground">최신 수정 기록 {activeCount}건(최대 12건)을 참고하고 같은 문구는 한 번만 반영합니다. 소재 선호는 글쓰기의 금지 목록으로 사용하지 않습니다.</p>
      </Card>
      <Card><form method="get" className="flex flex-wrap items-end gap-2">
        <Field label="범위" htmlFor="feedback-scope"><Select id="feedback-scope" name="scope" defaultValue={scope}><option value="all">전체</option><option value="topic">소재 선호</option><option value="expression">표현 피드백</option></Select></Field>
        <Field label="메모·원문 검색" htmlFor="feedback-query"><Input id="feedback-query" name="q" defaultValue={q} maxLength={200} placeholder="검색어" /></Field>
        {postId ? <input type="hidden" name="post" value={postId} /> : null}
        <Button type="submit">조회</Button><LinkButton href="/queue/feedback">전체 보기</LinkButton>
      </form></Card>
      {postId ? <p className="text-sm text-muted-foreground">글 #{postId}의 피드백을 보고 있습니다.</p> : null}
      {error ? <Alert tone="warn">{error}</Alert> : !list?.rows.length ? <Card><EmptyState icon={MessageSquareText} title="조건에 맞는 피드백이 없습니다" description="다른 검색어·범위를 선택하거나 승인 큐에서 피드백을 남겨 주세요." /></Card> : <>
        <p className="text-xs text-muted-foreground">피드백 {list.total}건 · 수정·삭제는 피드백에만 적용되고 원문은 바꾸지 않습니다.</p>
        {list.rows.map(row => <FeedbackEntry key={row.id} row={row} updatedLabel={formatSeoul(row.updated_at)} />)}
        <HistoryPager page={list.page} pages={list.pages} href={page => historyUrl('/queue/feedback', { scope, q, post: postId, page })} />
      </>}
    </div>
  </>
}
