# Meta 앱 셋업 — Threads API 토큰 발급

Threads에 글을 올리려면 Meta 개발자 앱을 만들고 **내 Threads 계정을 그 앱의 테스터로 등록**해야 한다.
전체 30~40분 정도 걸리고, 대부분 한 번만 하면 된다.

목표는 딱 하나다: **액세스 토큰 문자열을 얻어서 대시보드 설정 화면에 붙여넣기.**
토큰은 `.env`가 아니라 DB(`settings` 테이블)에 저장된다. 자동 갱신이 파일을 고치지 않아도 되게 하기 위한 것이다.

---

## 0. 두 가지 경로 중 하나만 고른다

| 경로 | 난이도 | 설명 |
|---|---|---|
| **A. User Token Generator (권장)** | 쉬움 | 앱 대시보드 버튼 한 번으로 60일 토큰을 받아서 붙여넣는다. redirect URI 설정이 아예 필요 없다. |
| B. OAuth 콜백 | 번거로움 | `https://localhost:4830` 인증서를 만들고 redirect URI를 등록한다. 여러 계정을 붙이거나 토큰을 UI에서 재발급하고 싶을 때만. |

**처음에는 무조건 A로 가라.** A로 받은 토큰도 60일짜리 long-lived 토큰이고, 앱이 매일 09:00에 자동 갱신하므로
사실상 계속 살아있다. B는 나중에 필요해지면 그때 추가하면 된다.

> ⚠️ 60일 안에 한 번도 갱신되지 않은 토큰은 **영구히 죽는다** (만료된 토큰은 갱신 불가).
> 맥을 두 달 이상 끄고 방치하면 토큰을 새로 발급받아야 한다. 대시보드 상단에 만료 D-day가 항상 표시된다.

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
이 둘은 앱 심사(App Review)를 통과해야 실제로 동작한다. 심사 전에는 검색해도 내 글만 나오므로
"모르는 사람 글에 답글" 기능은 지금 쓸 수 없다. 앱은 이 상태를 자동 감지해서 해당 기능을 비활성으로 표시한다.
승인을 받으면 코드가 자동으로 켜진다 — 지금은 신경 쓰지 않아도 된다.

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

앱이 저장 시점에 `GET /me`를 호출해 username과 user id를 확인하고, 만료 시각을 계산해 함께 저장한다.
잘못된 토큰이면 저장이 거부되므로 오타는 바로 알 수 있다.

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
npm run dev:https        # next dev --experimental-https (인증서 자동 생성)
```

### 콜백 URL 등록 시 함정 4가지

전부 결과가 똑같이 `Invalid redirect_uri` 로 나와서 원인 파악이 어렵다.

1. **콜백 필드 3개를 모두 채워야 저장된다.** Redirect Callback URL / Deauthorize Callback URL /
   Data Deletion Request URL — 하나라도 비면 **에러 없이 조용히 저장 실패**한다.
   Deauthorize와 Data Deletion에는 같은 호스트의 아무 경로나 넣으면 된다
   (예: `https://localhost:4830/api/token/deauthorize`, `https://localhost:4830/api/token/delete`).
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
- 만료 예정 날짜가 약 60일 뒤인지
- 상단 헤더의 토큰 칩이 초록색(D-60 근처)인지

그 다음 **게시물 → 수동 작성** 으로 텍스트 글 하나를 실제로 올려서
Threads 앱에서 보이는지 확인한다. (Phase 2에서 이 화면이 추가된다.)

---

## 자주 나오는 에러

| 증상 | 원인 |
|---|---|
| `Invalid redirect_uri` | 3단계 테스터 미수락 / 콜백 필드 3개 미입력 / 드롭다운 미클릭 / trailing slash 불일치 |
| `(#10) Application does not have permission for this action` | 2단계 권한 누락, 또는 심사 필요한 권한(`threads_keyword_search` 등)을 쓰려 한 경우 |
| 토큰 저장 시 "토큰이 유효하지 않습니다" | 복사할 때 문자열이 잘림 / 이미 만료됨 |
| 토큰 갱신 실패 로그 | 발급 후 24시간이 안 지났으면 갱신 불가(정상). 만료된 토큰이면 재발급만 가능 |
| 검색 결과에 내 글만 나옴 | 정상. `threads_keyword_search` 미승인 상태 |

## 쿼터 (24시간 이동 윈도우)

게시 250개 / 답글 1,000개 / 삭제 100개. 대시보드 홈에 실사용량이 표시된다
(`GET /{user-id}/threads_publishing_limit`). 하루 최대 3개 게시 설정으로는 한도에 닿을 일이 없다.
