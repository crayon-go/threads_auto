import { LinkButton, PageHeader } from '@/components/ui'
import { PersonaForm } from './persona-form'
import { getPersona } from '@/lib/services/persona'
import { personaEditVersion } from '@/lib/services/edit-versions'
import { listDeletionRules } from '@/lib/services/deletion-rules'
import { DeletionRules } from './deletion-rules'

export const dynamic = 'force-dynamic'

/**
 * 페르소나 전용 화면.
 *
 * 설정 화면에서 떼어낸 이유: 페르소나는 입력칸이 길고(관심사·말투·배경·지침 합쳐 6,200자)
 * 자주 다듬는 값인데, 연동 상태·토큰·스케줄러처럼 한 번 맞춰 놓고 안 건드리는 항목들
 * 아래에 묻혀 있어 매번 스크롤해야 했다.
 */
export default async function PersonaPage() {
  const persona = getPersona()
  const rules = listDeletionRules().map(({ id, rule, count, example }) => ({ id, rule, count, example }))

  return (
    <>
      <PageHeader
        title="페르소나"
        description="글과 답글을 쓰는 사람이 누구인지 정합니다. 생성 프롬프트에 그대로 들어갑니다."
        action={<LinkButton href="/queue/feedback">피드백 관리</LinkButton>}
      />

      <div className="flex flex-col gap-3">
        <PersonaForm persona={persona} version={personaEditVersion(persona)} />
        <DeletionRules rules={rules} />
      </div>
    </>
  )
}
