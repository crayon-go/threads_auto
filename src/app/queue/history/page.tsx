import Link from 'next/link'
import { History } from 'lucide-react'
import { Alert, Badge, Card, CardTitle, EmptyState, LinkButton, PageHeader } from '@/components/ui'
import { Field, Input, Select } from '@/components/form'
import { Button } from '@/components/button'
import { HistoryPager } from '@/components/history-pager'
import { HISTORY_STATES, generationHistoryDetail, listGenerationHistory, type HistoryState } from '@/lib/services/generation-history'
import { generationQuality } from '@/lib/services/generation-quality'
import { historyDateRange, historyUrl, pageNumber, queryValue } from '@/lib/services/history-filters'
import { formatSeoul, parseDbTime } from '@/lib/time'
import { QualityPanel } from './quality-panel'

export const dynamic = 'force-dynamic'
type Query = Record<string, string | string[] | undefined>
const tone = (status: HistoryState) => status === 'failed' ? 'danger' : status === 'partial' ? 'warn' : status === 'completed' ? 'success' : 'neutral'
const elapsed = (ms: number | null) => ms === null ? '미확인' : `${Math.round(ms / 1000).toLocaleString()}초`
const number = (value: number | null) => value === null ? '미확인' : value.toLocaleString()
const taskNames: Record<string,string> = { plan_post_topics: '소재 기획', edit_post_topics: '소재 편집', write_post_styles: '스타일 작성', write_post: '본문 작성', review_post_calculations: '계산 검토' }
const callStates: Record<string,string> = { running: '진행 중·응답 미확인', received: '응답 검증 중', success: '완료', invalid_output: '응답 형식 오류', http_rejection: 'API 거부', unknown: '결과 미확인', error: '오류' }

export default async function GenerationHistoryPage({ searchParams }: { searchParams: Promise<Query> }) {
  const params = await searchParams
  const statusValue = queryValue(params.status)
  const status = Object.hasOwn(HISTORY_STATES, statusValue) ? statusValue as keyof typeof HISTORY_STATES : 'all'
  const from = queryValue(params.from), to = queryValue(params.to)
  const range = historyDateRange(from, to)
  const batchValue = queryValue(params.batch)
  const batchId = /^\d+$/.test(batchValue) && Number.isSafeInteger(Number(batchValue)) && Number(batchValue) > 0 ? Number(batchValue) : undefined
  const error = range.error ?? (params.batch !== undefined && !batchId ? '유효한 생성 묶음 번호가 필요합니다.' : undefined)
  const base = { status, from, to }
  const detail = !error && batchId ? generationHistoryDetail(batchId, pageNumber(params.callsPage)) : null
  const list = !error && !batchId ? listGenerationHistory({ status, from: range.from, to: range.to, page: pageNumber(params.page) }) : null
  return <>
    <PageHeader title={batchId ? `생성 이력 #${batchId}` : '생성 이력'} description="승인 큐를 정리한 뒤에도 생성 결과와 사용량을 확인합니다."
      action={<div className="flex flex-wrap gap-2"><LinkButton href="/queue">승인 큐</LinkButton><LinkButton href="/queue/feedback">피드백 관리</LinkButton></div>} />
    <div className="flex flex-col gap-3">
      {error ? <Alert tone="warn">{error}<div className="mt-2"><LinkButton href="/queue/history">필터 초기화</LinkButton></div></Alert> : batchId ? <>
        <div><LinkButton href={historyUrl('/queue/history', { ...base, page: pageNumber(params.page) })}>이력 목록</LinkButton></div>
        {!detail ? <Card><EmptyState icon={History} title="생성 이력을 찾을 수 없습니다" description="목록에서 다른 묶음을 확인하세요." /></Card> : <>
          <Card as="section">
            <div className="flex flex-wrap items-center gap-2"><Badge tone={tone(detail.batch.history_state)}>{HISTORY_STATES[detail.batch.history_state]}</Badge>
              <span className="text-xs text-muted-foreground">접수 {formatSeoul(detail.batch.created_at)} · 종료 {formatSeoul(detail.batch.finished_at)}</span></div>
            <p className="mt-2 text-sm">요청 {detail.batch.requested}주제 · 생성 {detail.batch.made} · 실패 {detail.batch.failed} · 취소 {detail.batch.cancelled_count}</p>
            {detail.batch.last_error ? <p className="mt-2 whitespace-pre-wrap text-sm text-destructive">{detail.batch.last_error}</p> : null}
            <p className="mt-2 text-xs text-muted-foreground">기록 단계: {({ queued: '준비', media: '첨부 확인', planning: '소재 기획', editing: '소재 검토', writing: '본문 작성', completed: '완료', failed: '실패', cancelled: '취소' } as Record<string,string>)[detail.batch.stage] ?? detail.batch.stage}</p>
          </Card>
          <Card as="section"><CardTitle>연결된 글</CardTitle>
            {detail.links.length ? <ul className="space-y-2">{detail.links.map(post => <li key={post.id} className="border-l-2 border-border pl-2 text-sm">
              {post.status ? <Link className="text-primary underline" href={`/posts?post=${post.id}#post-${post.id}`}>글 #{post.id}</Link> : <span className="text-muted-foreground">글 #{post.id} · 현재 게시물 없음</span>}
              {post.point || post.text ? <p className="mt-1 whitespace-pre-wrap">{post.point || post.text?.slice(0, 180)}</p> : null}
            </li>)}</ul> : <p className="text-sm text-muted-foreground">연결 기록이 없습니다. 오래된 작업은 이미 정리된 글의 연결을 복원할 수 없을 수 있습니다.</p>}
          </Card>
          <Card as="section"><CardTitle>AI 호출 이력</CardTitle>
            {!detail.usage.calls ? <p className="text-sm text-muted-foreground">호출 기록이 없습니다. 과거 작업의 사용량을 0으로 추정하지 않습니다.</p> : <>
              <p className="text-sm">요청 {detail.usage.calls}회 · 오류 {detail.usage.failed}회 · 누적 처리 {elapsed(detail.usage.durationMs)}</p>
              <p className="mt-1 text-xs text-muted-foreground">확인된 사용량 합: 입력 {number(detail.usage.input)} · 출력 {number(detail.usage.output)} · 캐시 읽기 {number(detail.usage.cacheRead)} · 캐시 쓰기 {number(detail.usage.cacheWrite)}</p>
              <p className="mt-1 text-xs text-muted-foreground">사용량 미확인 {detail.usage.unrecorded}회(진행 중 포함). 누적 처리는 동시 호출 시간의 합이며 청구 금액은 별도 요율이 필요합니다.</p>
              <ol className="my-3 divide-y divide-border">{detail.calls.map(call => <li key={call.id} className="py-3">
                <div className="flex flex-wrap gap-2 text-sm"><span className="font-semibold">{taskNames[call.task] ?? call.task}</span><span>{callStates[call.status] ?? call.status}</span><span className="ml-auto font-mono text-xs">{elapsed(call.duration_ms)}</span></div>
                <p className="mt-1 text-xs text-muted-foreground">{formatSeoul(call.started_at)} · {call.response_model ?? '응답 모델 미확인'} · 입력 {number(call.input_tokens)} / 출력 {number(call.output_tokens)}</p>
                {call.existing_post_id ? <Link className="text-xs text-primary underline" href={`/posts?post=${call.existing_post_id}`}>글 #{call.existing_post_id} 확인</Link> : call.post_id ? <span className="text-xs text-muted-foreground">글 #{call.post_id} · 현재 게시물 없음</span> : null}
                {call.error ? <p className="mt-1 whitespace-pre-wrap text-sm text-destructive">{call.error}</p> : null}
              </li>)}</ol>
              <HistoryPager page={detail.page} pages={detail.pages} label="호출 이력 페이지" href={page => historyUrl('/queue/history', { ...base, batch: batchId, callsPage: page })} />
            </>}
          </Card>
        </>}
      </> : <>
        <Card><form method="get" className="flex flex-wrap items-end gap-2">
          <Field label="작업 상태" htmlFor="history-status"><Select id="history-status" name="status" defaultValue={status}>{Object.entries(HISTORY_STATES).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</Select></Field>
          <Field label="시작일 (한국 시간)" htmlFor="history-from"><Input id="history-from" name="from" type="date" defaultValue={from} /></Field>
          <Field label="종료일 (포함)" htmlFor="history-to"><Input id="history-to" name="to" type="date" defaultValue={to} /></Field>
          <Button type="submit">조회</Button><LinkButton href="/queue/history">초기화</LinkButton>
        </form></Card>
        <QualityPanel data={generationQuality(range)} />
        <p className="text-xs text-muted-foreground">생성 묶음 {list?.total ?? 0}개 · 종료 시각이 없는 기록은 미완료로 표시합니다. 상태 필터는 아래 목록에 적용됩니다.</p>
        {!list?.rows.length ? <Card><EmptyState icon={History} title="조건에 맞는 생성 이력이 없습니다" description="기간이나 상태 필터를 바꾸거나 승인 큐에서 새 소재를 생성하세요." /></Card>
          : <ol className="space-y-2">{list.rows.map(batch => {
            const start = parseDbTime(batch.created_at), end = parseDbTime(batch.finished_at)
            return <li key={batch.id}><Card as="article" className="md:grid md:grid-cols-[180px_1fr] md:gap-4">
              <div className="mb-2 md:mb-0"><Link className="font-mono text-primary underline" href={historyUrl('/queue/history', { ...base, batch: batch.id, page: list.page })}>묶음 #{batch.id}</Link>
                <p className="mt-1 text-xs text-muted-foreground">{formatSeoul(batch.created_at)}</p><div className="mt-2"><Badge tone={tone(batch.history_state)}>{HISTORY_STATES[batch.history_state]}</Badge></div></div>
              <div><p className="text-sm">요청 {batch.requested}주제 · 생성 {batch.made} · 실패 {batch.failed} · 취소 {batch.cancelled_count}</p>
                <p className="mt-1 text-xs text-muted-foreground">{start && end ? `전체 ${elapsed(Math.max(0,end.getTime()-start.getTime()))} · ` : ''}{batch.calls ? `AI 요청 ${batch.calls}회 · 누적 처리 ${elapsed(batch.apiMs)}` : 'AI 호출 기록 없음'} · 연결 기록 {batch.knownPosts}개 / 남은 글 {batch.remainingPosts}개</p>
                {batch.last_error ? <p className="mt-2 line-clamp-2 text-sm text-destructive">{batch.last_error}</p> : null}
              </div>
            </Card></li>
          })}</ol>}
        {list ? <HistoryPager page={list.page} pages={list.pages} href={page => historyUrl('/queue/history', { ...base, page })} /> : null}
      </>}
    </div>
  </>
}
