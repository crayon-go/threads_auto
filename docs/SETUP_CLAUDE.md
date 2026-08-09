# Claude 텍스트 생성 셋업

글·답글 생성과 스팸 판별에 Claude 를 쓴다. 경로는 두 가지이고 **하나만 채우면 된다.**

| | 경로 | 필요한 값 |
|---|---|---|
| **A (이 프로젝트 기본)** | AWS Bedrock 경유 | `AWS_BEARER_TOKEN_BEDROCK` |
| B | 1st party Anthropic API | `ANTHROPIC_API_KEY` |

`AWS_BEARER_TOKEN_BEDROCK` 이 있으면 Bedrock 을 쓰고, 없고 `ANTHROPIC_API_KEY` 가 있으면
그쪽으로 자동 전환된다 (`src/lib/env.ts` 의 `claudeBackend()`).

## A. Bedrock (설정 완료됨)

이미 Claude Code 를 Bedrock 으로 쓰고 있어서 `~/.zshrc` 의 값을 `.env.local` 에 복사해 뒀다.

```
AWS_BEARER_TOKEN_BEDROCK=<Bedrock API 키>
BEDROCK_REGION=ap-northeast-2
CLAUDE_MODEL=global.anthropic.claude-opus-5
CLAUDE_FAST_MODEL=global.anthropic.claude-haiku-4-5-20251001-v1:0
```

**모델 ID 에 `global.` 접두사가 붙는다** — 1st party 의 `claude-opus-5` 와 다르다.
경로를 B 로 바꾸면 `CLAUDE_MODEL` 도 `claude-opus-5` 로 함께 바꿔야 한다.

`CLAUDE_FAST_MODEL` 은 스팸 판별·점수 매기기처럼 값싼 판단에 쓴다 (Haiku). 비워 두면
`CLAUDE_MODEL` 을 그대로 쓴다.

> `~/.zshrc` 의 토큰을 새로 발급하면 `.env.local` 도 함께 갱신해야 한다.
> 앱은 셸 환경변수가 아니라 `.env.local` 을 읽는다 (`npm start` 를 launchd 로 띄우면
> 셸 프로필이 로드되지 않기 때문에 의도적으로 이렇게 뒀다).

## ⚠️ Bedrock 의 실측 제약 — 코드를 "고치지" 말 것

`ap-northeast-2` / `global.anthropic.claude-opus-5` 로 **실제 호출해 확인한** 내용이다.
공식 문서의 지원 표에는 지원된다고 나오지만 실제로는 거부된다.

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
CLAUDE_MODEL=claude-opus-5       # global. 접두사 없음
CLAUDE_FAST_MODEL=claude-haiku-4-5
```

이 경로는 위 표의 제약이 없어서 `output_config.format` 을 쓸 수 있지만, 코드는 두 경로
모두에서 동작하도록 강제 tool_use 방식을 그대로 쓴다 (분기를 두 개 유지할 이유가 없다).

## 확인

설정 화면 **연동 상태**에서 `Claude (AWS Bedrock)` 이 초록으로 바뀌고 리전·모델 ID 가
같이 표시된다. 값을 바꾼 뒤에는 서버를 재시작해야 반영된다.
