# Claude 텍스트 생성 셋업

글·답글 생성과 스팸 판별에 Claude 를 쓴다. 경로는 두 가지이고 **하나만 채우면 된다.**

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
CLAUDE_FAST_MODEL=arn:aws:bedrock:ap-northeast-2:<ACCOUNT_ID>:application-inference-profile/<HAIKU_PROFILE_ID>
```

프로파일 ARN은 `messages.create`의 `model`에 변환 없이 전달한다. 별도 Converse API로 바꿀 필요는 없다. `global.anthropic...` 같은 AWS 관리형 교차 리전 프로파일 ID와 계정별 application inference profile ARN은 서로 다르다.
`BEDROCK_REGION`은 호출에 사용할 리전과 맞춘다. 경로를 B로 바꾸면 `CLAUDE_MODEL`도 Anthropic 모델 ID로 바꿔야 한다.

Claude Code의 `~/.zshrc`에 있는 `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_FABLE_MODEL`은 이 앱의 설정 이름이 아니다. 앱은 셸 파일을 source하지 않으며 기본/빠른 판단의 두 역할만 사용한다. 기본은 Opus ARN을 `CLAUDE_MODEL`, 빠른 판단은 Haiku ARN을 `CLAUDE_FAST_MODEL`에 넣는다. Sonnet/Fable을 쓰려면 해당 역할의 값을 명시적으로 바꾼다.

`CLAUDE_FAST_MODEL` 은 스팸 판별·점수 매기기처럼 값싼 판단에 쓴다 (Haiku). 비워 두면
`CLAUDE_MODEL` 을 그대로 쓴다.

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

**그래서 구조화 출력을 강제 tool_use 로 구현했다.** 스키마를 툴 입력으로 넘기고
`tool_choice` 로 그 툴을 강제한 뒤, 돌아온 값을 **zod 로 우리가 검증한다**
(`generateStructured()`). `strict` 를 못 쓰니 모델이 스키마를 어길 수 있는데, 그 경우는
zod 에서 잡아 `ClaudeError` 로 던진다 — 셀프테스트에 이 케이스가 들어 있다.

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
CLAUDE_FAST_MODEL=claude-haiku-5-5
```

코드는 두 경로 모두에서 tool_use 로 구조화 응답을 받는다. 강제 `tool_choice` 와 thinking 끄기는 전용 fast 모델(Haiku)에만 보낸다 — Opus 5.5 는 둘 다 400 으로 거부한다. 현재 공급자별 기능 지원을 위 과거 표만으로 단정하지 않는다.

## 확인

설정 화면의 연동 상태는 설정값 존재를 표시하며 인증·모델 가용성·출력 품질을 보장하지 않는다. 값을 바꾼 뒤에는 서버를 재시작해야 반영된다.
유료 생성 확인은 별도 승인 후 소량으로 진행한다. `THREADS_MOCK=1`은 Claude 호출을 차단하는 샌드박스가 아니다.
