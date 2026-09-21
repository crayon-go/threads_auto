# Meta 앱 셋업 — Threads API 토큰 발급

Threads에 글을 올리려면 Meta 개발자 앱을 만들고 **내 Threads 계정을 그 앱의 테스터로 등록**해야 한다.
전체 30~40분 정도 걸리고, 대부분 한 번만 하면 된다.

목표는 딱 하나다: **액세스 토큰 문자열을 얻어서 대시보드 설정 화면에 붙여넣기.**
토큰은 `.env`가 아니라 DB(`settings` 테이블)에 저장된다. 자동 갱신이 파일을 고치지 않아도 되게 하기 위한 것이다.
저장·갱신·OAuth는 외부 호출과 로컬 상태 변경을 수반하므로 별도 승인 후 진행한다. 스케줄러는 `ENABLE_SCHEDULER=0`을 유지한다. 백업·재시작은 [로컬 운영 절차](LOCAL_OPERATIONS.md)를 참고한다.

---

## 0. 두 가지 경로 중 하나만 고른다

| 경로 | 난이도 | 설명 |
|---|---|---|
| **A. User Token Generator (권장)** | 쉬움 | 앱 대시보드에서 발급해 붙여넣는다. 실제 만료는 저장 시 검증한다. redirect URI 설정은 필요 없다. |
| B. OAuth 콜백 | 번거로움 | `https://localhost:4830` 인증서를 만들고 redirect URI를 등록한다. OAuth 연결이 필요할 때 선택한다. 다중 계정 동시 운영 기능은 아니다. |

처음에는 A가 간단하다. 장기 토큰도 무기한 유효한 것은 아니다. 앱은 공급자가 확인한 실제 발급·만료 시각을 사용하며 임의로 60일을 더하지 않는다.
자동 갱신은 스케줄러가 실행 중일 때 매일 09:00에 필요 여부를 확인한다. 만료·권한·API 대기 상태 등에 따라 갱신할 수 없으므로 성공을 가정하지 않는다.

> 만료된 토큰은 갱신할 수 없다. 저장된 실제 만료일을 확인하고, 만료됐다면 별도 승인 후 새로 발급한다. 정보가 미확인인 상태를 유효한 장기 토큰으로 간주하지 않는다.

---

## 1. 개발자 계정 + 앱 생성

1. https://developers.facebook.com 접속 → 우상단 **My Apps** → 개발자 등록(전화번호 인증)
2. **Create App** 클릭
3. 앱 이름은 아무거나 (예: `threads-auto`). 사용자에게 노출되지 않는다.
4. **Use case 선택 화면에서 반드시 `Threads API`를 고른다.**
   - 다른 use case로 만들면 Threads 메뉴가 안 나온다. 잘못 골랐으면 앱을 새로 만드는 게 빠르다.
5. 생성 후 좌측 메뉴에 **Threads API** 항목이 보이는지 확인한다.

## 2. 권한(scope) 추가

좌측 **Threads API → Customize use case** 에서 아래 권한을 추가한다.

| 권한 | 왜 필요한가 |
|---|---|
| `threads_basic` | 필수. 계정 정보 조회 + **토큰 갱신 자격** |
| `threads_content_publish` | 글 게시 |
| `threads_read_replies` | 내 글에 달린 답글 수집 |
| `threads_manage_replies` | 답글 작성 + 스팸 답글 숨기기 |
| `threads_manage_insights` | 팔로워·조회수 지표 수집 |

**추가하지 않는 것:** `threads_keyword_search`, `threads_manage_mentions`.
키워드로 모르는 사람의 글을 찾아 먼저 답하는 기능은 제거됐다. 권한 심사를 통과해도 코드가 자동으로 활성화되지 않는다.

## 3. 내 계정을 Threads Tester로 등록 ⚠️ 빠뜨리기 쉬움

심사를 받지 않은 앱은 "앱에 역할이 있는 사용자"에게만 권한을 줄 수 있다.
그래서 **내 계정을 내 앱의 테스터로 등록하고, Threads 쪽에서 수락**해야 한다.

1. 앱 대시보드 → **App roles → Roles** → **Add People** → **Threads Tester**
2. 내 Threads 계정 username을 넣고 초대
3. **수락은 Meta 대시보드가 아니라 Threads에서 한다:**
   - https://www.threads.net 로그인 → **계정 설정(Settings) → 웹사이트 권한(Website permissions) → 초대(Invites)**
   - 앱 초대를 **수락(Accept)**
4. 대시보드 Roles 화면에서 상태가 `Pending`이 아니라 활성으로 바뀐 것을 확인

> 이 단계를 건너뛰면 토큰 발급이나 OAuth에서 **`Invalid redirect_uri`** 같은 엉뚱한 에러가 난다.
> URI 문제가 아니라 테스터 미수락이 원인인 경우가 많다.

## 4-A. 토큰 발급 — User Token Generator (권장 경로)

1. 앱 대시보드 → **Threads API → Settings**
2. **User Token Generator** 섹션에서 내 계정 옆의 **Generate access token** 클릭
3. Threads 로그인 및 권한 동의 → **토큰 문자열이 표시된다**
4. **전체를 복사** (앞의 `TH` 로 시작하고 상당히 길다. 잘리지 않게 주의)
5. 이 프로젝트 대시보드 → **설정 → Threads 토큰** 에 붙여넣고 저장

앱이 저장 시점에 `GET /me`와 `/debug_token`으로 계정, 실제 발급·만료 시각과 권한을 확인한다.
검증 실패 시 기존 토큰을 새 입력으로 덮어쓰지 않는다. API 대기나 응답 불명은 오타로 단정하지 말고 안내를 확인한다.
기존 장기 토큰의 갱신 요청 자체에는 Meta 앱 ID/시크릿을 사용하지 않는다. 앱 정보는 아래 OAuth와 토큰 교환에 필요하다.

여기까지 하면 끝이다. **4-B는 읽지 않아도 된다.**

## 4-B. 토큰 발급 — OAuth 콜백 (선택)

`https://localhost:4830/api/token/callback` 으로 인증 코드를 받아 토큰을 교환하는 방식이다.

### redirect URI는 HTTPS가 필수다

Meta 대시보드는 `http://` 스킴을 아예 거부한다 — *"Redirect URIs: HTTPS is required for all redirect URLs."*
차단 기준은 **스킴이지 호스트명이 아니다.** 그래서 `https://localhost:4830/...` 은 등록된다.

Meta는 이 URL을 서버에서 fetch하지 않는다. 브라우저만 그 주소로 보낼 뿐이고, 토큰 교환 때는
authorize 요청에 쓴 문자열과 **완전히 같은지**만 비교한다. 즉 외부에서 접속 가능할 필요도, 공인 인증서도 필요 없다.
로컬에서 신뢰되는 인증서만 있으면 된다.

```bash
brew install mkcert
mkcert -install          # 로컬 CA를 시스템 신뢰 저장소에 등록
ENABLE_SCHEDULER=0 npm run dev:https  # 기존 서버를 중지한 뒤 실행
```

### 콜백 URL 등록 시 함정 4가지

아래는 과거 셋업에서 관측한 주의점이다. 확인 날짜는 기록돼 있지 않으며, 현재 Meta 화면·필수 필드는 달라질 수 있다.

1. 과거 화면에서는 Redirect Callback URL / Deauthorize Callback URL / Data Deletion Request URL 누락 시 저장이 되지 않았다. 현재 요구사항을 확인하고 저장 결과를 다시 읽는다. 임의 경로를 입력했다고 해당 해제·삭제 기능이 구현되는 것은 아니다.
2. **URL을 타이핑한 뒤 나타나는 드롭다운 제안을 클릭해야 값이 커밋된다.** 알려진 대시보드 버그로,
   그냥 입력만 하고 저장하면 빈 값으로 저장된다.
3. **테스터 수락(3단계)이 안 돼 있으면 URI가 맞아도 이 에러가 난다.**
4. **저장 후 값을 다시 읽어서 복사한다.** 대시보드가 끝에 슬래시(`/`)를 자동으로 붙이는 경우가 있다.
   `.env.local` 의 `THREADS_REDIRECT_URI` 는 **저장된 문자열과 한 글자도 다르면 안 된다.**

### `.env.local` 채우기

```
META_APP_ID=<앱 대시보드 → App settings → Basic → App ID>
META_APP_SECRET=<같은 화면의 App Secret, Show 클릭>
THREADS_REDIRECT_URI=https://localhost:4830/api/token/callback
```

App Secret은 절대 커밋하지 않는다. `.env*` 는 `.gitignore` 에 들어 있다.

이후 대시보드 **설정 → Threads 토큰 → OAuth로 연결** 을 누르면
short-lived(1시간) → long-lived(60일) 교환까지 앱이 자동으로 처리한다.
authorization code는 **1시간 유효 + 1회용**이라 실패하면 처음부터 다시 눌러야 한다.

---

## 5. 확인

대시보드 **설정** 화면에서:
- 계정 / 사용자 ID 가 내 계정으로 채워졌는지
- 공급자가 검증한 실제 만료일과 필요한 권한이 표시되는지
- 토큰 정보 미확인·API 대기·접근 차단 안내가 있는지

토큰 검증 성공은 실제 게시 성공을 보장하지 않는다. 소량 실게시 검증은 별도 승인 후 진행하며, 이 셋업 확인만으로 스케줄러를 켜거나 기존 승인 글을 게시하지 않는다.

---

## 자주 나오는 에러

| 증상 | 원인 |
|---|---|
| `Invalid redirect_uri` | 3단계 테스터 미수락 / 콜백 필드 3개 미입력 / 드롭다운 미클릭 / trailing slash 불일치 |
| `(#10) Application does not have permission for this action` | 2단계 권한 누락, 또는 심사 필요한 권한(`threads_keyword_search` 등)을 쓰려 한 경우 |
| 토큰 저장 시 "토큰이 유효하지 않습니다" | 복사할 때 문자열이 잘림 / 이미 만료됨 |
| 토큰 갱신 실패 로그 | 발급 후 24시간이 안 지났으면 갱신 불가(정상). 만료된 토큰이면 재발급만 가능 |

## 쿼터 (24시간 이동 윈도우)

게시 250개 / 답글 1,000개 / 삭제 100개는 기존 안내 기준이며 실제 응답·권한·정책을 우선한다. 대시보드 홈은 `GET /{user-id}/threads_publishing_limit`로 사용량을 조회하므로 오프라인 화면이 아니다. 한도 이내라도 성공이나 플랫폼 제재 방지를 보장하지 않는다.
