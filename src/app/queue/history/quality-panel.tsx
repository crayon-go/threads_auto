import { Card, CardTitle, LinkButton } from '@/components/ui'
import { FEEDBACK_LABELS, type FeedbackKind } from '@/lib/feedback'
import type { generationQuality } from '@/lib/services/generation-quality'

export function QualityPanel({ data }: { data: ReturnType<typeof generationQuality> }) {
  return <Card as="section">
    <CardTitle action={<LinkButton href="/queue/feedback">피드백 관리</LinkButton>}>사용 결과 점검</CardTitle>
    <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
      <div><dt className="text-muted-foreground">선택 기록이 있는 글</dt><dd className="mt-1 font-mono text-lg">{data.chosen}개</dd></div>
      <div><dt className="text-muted-foreground">두 번 이상 작성한 글</dt><dd className="mt-1 font-mono text-lg">{data.repeatedPosts}개</dd></div>
      <div><dt className="text-muted-foreground">같은 글의 추가 작성 요청</dt><dd className="mt-1 font-mono text-lg">{data.extraWrites}회</dd></div>
    </dl>
    <p className="mt-2 text-xs text-muted-foreground">선택한 기간의 기록 기준입니다. 작성 횟수는 성공한 AI 작성 호출을 세며 자동 재요청도 포함합니다. 수동 수정 횟수나 게시 성공률은 아닙니다.</p>
    <div className="mt-3 grid gap-3 md:grid-cols-2">
      <div><h3 className="mb-1 text-sm font-semibold">남아 있는 피드백</h3>
        {data.feedback.length ? <ul className="space-y-1 text-sm">{data.feedback.map(row => <li key={row.kind}>{FEEDBACK_LABELS[row.kind as FeedbackKind] ?? row.kind} <span className="font-mono">{row.count}건</span></li>)}</ul>
          : <p className="text-xs text-muted-foreground">이 기간의 피드백이 없습니다.</p>}
      </div>
      <div><h3 className="mb-1 text-sm font-semibold">자주 고른 스타일</h3>
        {data.styles.length ? <ul className="space-y-1 text-sm">{data.styles.map(row => <li key={row.name}>{row.name} <span className="font-mono">{row.count}개 글</span></li>)}</ul>
          : <p className="text-xs text-muted-foreground">스타일 선택 기록이 쌓이면 표시합니다.</p>}
      </div>
      <div><h3 className="mb-1 text-sm font-semibold">최근 선택한 소재</h3>
        {data.chosenTopics.length ? <ul className="space-y-2 text-sm">{data.chosenTopics.map(row => <li key={row.point} className="border-l-2 border-primary pl-2">{row.point}</li>)}</ul>
          : <p className="text-xs text-muted-foreground">선택한 소재의 요약이 없습니다.</p>}
      </div>
      <div><h3 className="mb-1 text-sm font-semibold">다시 쓰지 않도록 기록된 소재</h3>
        {data.discarded.length ? <ul className="space-y-2 text-sm">{data.discarded.map((row, i) => <li key={i} className="border-l-2 border-border pl-2">{row.point}</li>)}</ul>
          : <p className="text-xs text-muted-foreground">해당 기록이 없습니다.</p>}
      </div>
    </div>
    {data.failures.length ? <div className="mt-3 border-t border-border pt-3"><h3 className="mb-2 text-sm font-semibold">최근 남아 있는 오류</h3>
      <ul className="space-y-2 text-sm">{data.failures.map(row => <li key={row.id}><a className="text-primary underline" href={`/queue/history?batch=${row.id}`}>묶음 #{row.id}</a> · {row.last_error}</li>)}</ul>
    </div> : null}
  </Card>
}
