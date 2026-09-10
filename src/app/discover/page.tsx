import { Search, ShieldAlert } from 'lucide-react'
import { Alert, Card, EmptyState, PageHeader } from '@/components/ui'
import { isClaudeConfigured } from '@/lib/clients/claude'
import { isMockMode } from '@/lib/env'
import { listCandidatesForView } from '@/lib/services/keyword-scout'
import { getSettings, hasToken } from '@/lib/settings'
import { CandidateCard } from './candidate-card'
import { KeywordForm } from './keyword-form'
import { ScoutButtons } from './scout-buttons'

export const dynamic = 'force-dynamic'

export default function DiscoverPage() {
  const settings = getSettings()
  const approved = settings.keyword_search_approved
  const candidates = listCandidatesForView()
  const canCallApi = hasToken() || isMockMode()

  return (
    <>
      <PageHeader
        title="키워드 소통"
        description="키워드로 다른 사람의 게시물을 찾아 답글로 소통합니다."
        action={
          <ScoutButtons
            canCallApi={canCallApi}
            approved={approved}
            hasKeywords={settings.keywords.length > 0}
          />
        }
      />

      <div className="flex flex-col gap-3">
        {!approved ? (
          <Alert tone="warn" icon={ShieldAlert} title="앱 심사가 필요한 기능입니다">
            <p>
              Threads API는 <code className="font-mono">threads_keyword_search</code> 권한이 승인되기
              전에는 <strong>내가 쓴 글만</strong> 검색 결과로 돌려줍니다. 그래서 모르는 사람의
              게시물을 찾아 답글을 다는 것은 지금 불가능합니다.
            </p>
            <p className="mt-1">
              승인을 받으려면 <strong>developers.facebook.com</strong> 의 이 앱 → 앱 검수(App Review) →
              권한 및 기능에서 <code className="font-mono">threads_keyword_search</code> 의 고급
              액세스를 요청합니다. 심사에는 사용 사례 설명, 로그인부터 검색 결과 활용까지 보여 주는
              화면 녹화, 개인정보처리방침 URL, 그리고 <strong>최근 30일 안에 이 권한으로 성공한 API
              호출 1회</strong>가 필요합니다 — 마지막 항목은 위의 &lsquo;심사 상태 확인&rsquo; 버튼이
              채워 줍니다.
            </p>
            <p className="mt-1">
              그동안의 성장 경로는 ① 좋은 글 + 토픽 태그로 유입, ② 받은 답글에 되질문으로 대화 지속,
              ③ 스레드 이어쓰기입니다. 심사가 통과되면 &lsquo;심사 상태 확인&rsquo;이 이를 감지해 이
              기능이 자동으로 활성화됩니다.
            </p>
          </Alert>
        ) : null}

        <KeywordForm keywords={settings.keywords} />

        {candidates.length === 0 ? (
          <Card>
            <EmptyState
              icon={Search}
              title="발굴된 후보가 없습니다"
              description={
                approved
                  ? '키워드 검색 잡이 하루 2회(10:20, 20:20) 후보를 수집합니다. 지금 모아 보려면 "지금 발굴"을 누르세요.'
                  : '앱 심사 승인 후 이 목록이 채워집니다. 위에서 키워드를 미리 등록해 두세요.'
              }
            />
          </Card>
        ) : (
          <ul className="flex flex-col gap-2">
            {candidates.map((c) => (
              <li key={c.id}>
                <CandidateCard
                  id={c.id}
                  keyword={c.keyword}
                  author={c.author_username}
                  text={c.text}
                  permalink={c.permalink}
                  score={c.score}
                  aiComment={c.ai_comment}
                  status={c.status}
                  draftText={c.draft_text}
                  approved={approved}
                  claudeReady={isClaudeConfigured()}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}
