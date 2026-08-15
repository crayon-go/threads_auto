import { Wand2 } from 'lucide-react'
import { Alert, Card, CardTitle, PageHeader } from '@/components/ui'
import { isAzureImageConfigured } from '@/lib/clients/azure-image'
import { STUDIO_DIR, relativeToProject } from '@/lib/media/paths'
import {
  availableModels,
  listJobs,
  reapStaleJobs,
  type StudioJobRow,
} from '@/lib/services/studio'
import { timeAgo } from '@/lib/time'
import { StudioForm } from './studio-form'
import { JobHistory, type JobHistoryView } from './job-history'

export const dynamic = 'force-dynamic'

export default async function StudioPage() {
  const azureReady = isAzureImageConfigured()
  // 서버가 재시작되면 running 잡의 실행 주체가 사라진다 → 화면에 "생성 중" 이 영원히
  // 남지 않게 화면을 열 때 한 번 정리한다.
  if (azureReady) reapStaleJobs()

  const { models, error } = azureReady
    ? await availableModels()
    : { models: [], error: null }
  const jobs = listJobs(10)

  return (
    <>
      <PageHeader
        title="이미지 생성"
        description={`사진과 프롬프트로 1~8장을 만듭니다. 결과는 ${relativeToProject(STUDIO_DIR)} 에 저장됩니다.`}
      />

      <div className="flex flex-col gap-3">
        {!azureReady ? (
          <Alert tone="danger" title="Azure OpenAI 설정이 비어 있습니다">
            <code className="font-mono">AZURE_OPENAI_API_KEY</code> 와{' '}
            <code className="font-mono">AZURE_OPENAI_ENDPOINT</code> 가 있어야 이미지를 만들 수
            있습니다. <code className="font-mono">.env.local</code> 을 채우고 서버를 다시 시작하세요.
          </Alert>
        ) : error ? (
          <Alert tone="warn" title="모델 목록을 가져오지 못했습니다">
            {error}
          </Alert>
        ) : null}

        <Card as="section">
          <CardTitle icon={Wand2}>새로 생성</CardTitle>
          <StudioForm models={models} disabled={!azureReady || models.length === 0} />
        </Card>

        {jobs.length > 0 ? <JobHistory jobs={jobs.map(toHistoryView)} /> : null}
      </div>
    </>
  )
}

/** 히스토리 카드에 넘길 최소 정보. 시각 포맷은 서버에서 끝낸다. */
function toHistoryView(job: StudioJobRow): JobHistoryView {
  return {
    id: job.id,
    status: job.status,
    count: job.count,
    model: job.model,
    quality: job.quality,
    prompt: job.prompt,
    sourceName: job.source_name,
    error: job.error,
    outputTokens: job.output_tokens,
    when: timeAgo(job.created_at),
  }
}
