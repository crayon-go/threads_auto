# Claude 텍스트 생성 셋업

글·답글·소재 기획·사진 검사/분류·스팸 판단에 공통 Opus 모델을 쓴다. 경로는 두 가지이고 **하나만 채우면 된다.**

| | 경로 | 필요한 값 |
|---|---|---|
| **A (이 프로젝트 기본)** | AWS Bedrock 경유 | `AWS_BEARER_TOKEN_BEDROCK` |
| B | 1st party Anthropic API | `ANTHROPIC_API_KEY` |

`AWS_BEARER_TOKEN_BEDROCK` 이 있으면 Bedrock 을 쓰고, 없고 `ANTHROPIC_API_KEY` 가 있으면
그쪽으로 자동 전환된다 (`src/lib/env.ts` 의 `claudeBackend()`).

## A. Bedrock

사용할 계정의 Bedrock 자격 증명을 `.env.local` 또는 승인된 실행 환경에 설정한다. 이 문서는 현재 머신의 설정 여부를 보장하지 않는다.

```
AWS_BEARER_TOKEN_BEDROCK=<Bedrock API 키>
BEDROCK_REGION=ap-northeast-2
CLAUDE_MODEL=arn:aws:bedrock:ap-northeast-2:<ACCOUNT_ID>:application-inference-profile/<OPUS_5_5_PROFILE_ID>
```

프로파일 ARN은 `messages.create`의 `model`에 변환 없이 전달한다. 별도 Converse API로 바꿀 필요는 없다. `global.anthropic...` 같은 AWS 관리형 교차 리전 프로파일 ID와 계정별 application inference profile ARN은 서로 다르다.
`BEDROCK_REGION`은 호출에 사용할 리전과 맞춘다. 경로를 B로 바꾸면 `CLAUDE_MODEL`도 Anthropic 모델 ID로 바꿔야 한다.

Claude Code의 `~/.zshrc`에 있는 모델 변수들은 이 앱의 설정 이름이 아니다. 앱은 셸 파일을 source하지 않는다. Opus 프로파일을 `CLAUDE_MODEL`에 넣으면 모든 Claude 기능이 그 모델을 사용한다.

이전 `CLAUDE_FAST_MODEL` 설정은 더 이상 사용하지 않는다. [Opus 통일과 실제 검증](OPUS_UNIFICATION.md)을 참고한다.

앱은 `process.env`를 읽고 Next.js가 `.env.local` 등 환경 파일을 로드한다. 이미 설정된 프로세스 환경값이 파일보다 우선할 수 있다. launchd는 셸 프로필을 로드하지 않으므로 터미널과 같은 값이라고 가정하지 않는다.
토큰 변경은 별도 승인 후 실제 사용하는 설정 원본에 반영하고 재시작한다. [로컬 운영 절차](LOCAL_OPERATIONS.md)를 참고한다.

## 과거 Bedrock 관측

아래는 `ap-northeast-2` / `global.anthropic.claude-opus-5`의 과거 관측 기록이다. 확인 날짜는 기록돼 있지 않다. 현재 모델·SDK의 가용성이나 기능 지원을 다시 검증한 결과가 아니며, 이 문서 정리에서는 유료 호출을 하지 않았다.

| 기능 | Bedrock 결과 |
|---|---|
| `output_config.format` (구조화 출력) | **400** `output_config.format: Extra inputs are not permitted` — beta 헤더 `structured-outputs-2025-11-13` / `2026-02-01` 둘 다 동일 |
| `strict: true` 툴 | **400** `tools.0.custom.strict: Extra inputs are not permitted` |
| `thinking: {type:'enabled', budget_tokens}` | **400** — 에러가 직접 `Use "thinking.type.adaptive"` 라고 안내 |
| `thinking: {type:'adaptive'}` / `{type:'disabled'}` | ✅ |
| 강제 `tool_use` (`tool_choice: {type:'tool'}`) | ✅ |
| 비전 (base64 이미지) | ✅ |
| 스트리밍 | ✅ |
| 토큰 카운팅 · Batch API · 프롬프트 캐싱 | ❌ (SDK 타입에서도 제외돼 있다) |

당시에는 강제 tool_use를 사용했다. 현재 Opus는 `tool_choice: auto`와 호출 지시로 구조화 응답을 받고,
돌아온 값을 zod로 검증한다. 툴 호출이 없거나 스키마가 다르면 `ClaudeError`로 구분한다.

## 패키지 버전 주의

`@anthropic-ai/bedrock-sdk` 는 `@anthropic-ai/sdk >=0.115.1` 을 요구한다. 최상위 sdk 가
그보다 낮으면 npm 이 bedrock-sdk 안에 **사본을 하나 더** 설치하고, 그러면 서로 다른
`Messages` 타입 두 개가 생겨 `messages.create` 가 컴파일 에러("not assignable")를 낸다.

```bash
npm ls @anthropic-ai/sdk    # 'deduped' 로 나와야 정상
```

## B. 1st party Anthropic API 로 바꾸려면

```
AWS_BEARER_TOKEN_BEDROCK=        # 비운다 (있으면 이쪽이 우선한다)
ANTHROPIC_API_KEY=sk-ant-...
CLAUDE_MODEL=claude-opus-5-5     # global. 접두사 없음
```

두 경로 모두 adaptive thinking과 `tool_choice: auto`를 사용한다. Opus 5.5가 거부하는 강제 tool 선택과 thinking disabled는 보내지 않는다. 현재 공급자별 기능 지원을 위 과거 표만으로 단정하지 않는다.

## 확인

설정 화면의 연동 상태는 설정값 존재를 표시하며 인증·모델 가용성·출력 품질을 보장하지 않는다. 값을 바꾼 뒤에는 서버를 재시작해야 반영된다.
유료 생성 확인은 별도 승인 후 소량으로 진행한다. `THREADS_MOCK=1`은 Claude 호출을 차단하는 샌드박스가 아니다.
