# threads_auto

Threads 계정을 페르소나 기반으로 자동 운영하는 대시보드. 글을 만들고, 승인받고, 올리고, 달린 답글에 되질문형으로 답하고, 성과를 기록한다. 공식 Threads API만 쓴다 (브라우저 자동화 없음).

- 로컬 단일 앱: Next.js 15 + SQLite + node-cron
- 접속: <http://localhost:4830>
- 텍스트 생성: Claude Opus 5 (AWS Bedrock 경유)
- 사진 변형: Azure OpenAI gpt-image-2
- 미디어 공개 URL: Cloudflare R2 presigned URL (6시간 만료)

---

## 1. 빠른 시작

```bash
npm install
cp .env.example .env.local     # 값을 채운다 (아래 3절)
npm run dev                    # UI 개발용 — 스케줄러 꺼짐
```

토큰과 R2가 아직 없어도 화면은 다 돌아간다. `.env.local` 에 `THREADS_MOCK=1` 을 두면 Threads API를 호출하지 않고 가짜 응답으로 전체 흐름을 볼 수 있다.

상시 운영은 `npm run dev` 가 아니라 **`npm run build && npm start`** 로 띄운다 (4절).

### npm 스크립트

| 명령 | 용도 |
|---|---|
| `npm run dev` | 개발 서버 (HMR). 스케줄러는 `ENABLE_SCHEDULER=1` 이어도 재시작마다 다시 등록돼 운영엔 부적합 |
| `npm run dev:https` | `https://localhost:4830` 으로 개발 서버. **Threads OAuth 콜백을 쓸 때만** 필요 |
| `npm run build` | 프로덕션 빌드 |
| `npm start` | 프로덕션 서버 — **상시 운영은 이것** |
| `npm run lint` | ESLint |

타입 체크는 `npx tsc --noEmit`.

---

## 2. 처음 한 번만 하는 셋업

순서대로 해야 한다. 1번이 없으면 아무것도 못 올린다.

1. **Meta 앱 + Threads 토큰** → [docs/SETUP_META.md](docs/SETUP_META.md)
   본인 계정을 Threads Tester로 초대하고 threads.net에서 **수락**까지 해야 한다. 수락을 안 하면 URI가 맞아도 `Invalid redirect_uri` 가 난다.
   발급한 토큰은 `.env` 가 아니라 **설정 화면에 붙여넣는다** (DB에 저장 → 자동 갱신 시 파일 수정 불필요).
2. **Cloudflare R2** → [docs/SETUP_R2.md](docs/SETUP_R2.md)
   사진·비디오를 올릴 때만 필요하다. 텍스트 글만 올릴 거면 건너뛰어도 된다.
   r2.dev 공개 액세스는 **켜지 않는다** (presigned URL을 쓴다).
3. **Claude (Bedrock)** → [docs/SETUP_CLAUDE.md](docs/SETUP_CLAUDE.md)
4. **페르소나·스케줄** — 설정 화면에서 나이·직업·톤·관심사를 채운다. 이게 모든 글의 어투를 결정한다.
5. **사진 넣기** — `media/inbox/` 에 파일을 넣으면 10분마다 도는 스캐너가 대장에 등록한다. 미디어 화면의 "지금 스캔" 을 누르면 즉시 반영된다.

---

## 3. 환경변수

전체 목록과 설명은 `.env.example` 에 있다. 값을 바꾼 뒤에는 **서버를 재시작**해야 반영된다.

| 키 | 필요 시점 | 비고 |
|---|---|---|
| `AWS_BEARER_TOKEN_BEDROCK` | 글·답글 생성 | Bedrock 경로. Claude Code를 Bedrock으로 쓰고 있으면 같은 값 |
| `BEDROCK_REGION` | 위와 함께 | 기본 `ap-northeast-2` |
| `CLAUDE_MODEL` | 선택 | Bedrock은 `global.` 접두사가 붙는다 |
| `CLAUDE_FAST_MODEL` | 선택 | 스팸 판별처럼 값싼 판단용 |
| `ANTHROPIC_API_KEY` | Bedrock 대신 쓸 때 | 이때 `CLAUDE_MODEL=claude-opus-5` |
| `AZURE_OPENAI_API_KEY` | 사진 변형 | 없으면 변형을 건너뛰고 원본을 그대로 올린다 |
| `META_APP_ID` / `META_APP_SECRET` | 토큰 교환·자동 갱신 | 토큰을 붙여넣기만 해도 게시는 되지만, **자동 갱신에는 필요** |
| `THREADS_REDIRECT_URI` | OAuth를 쓸 때 | HTTPS 필수. Meta 대시보드 값과 **문자열이 완전히 같아야** 한다 |
| `MEDIA_HOST` | 미디어 게시 | `r2` (권장) 또는 `tunnel` |
| `R2_*` | `MEDIA_HOST=r2` | 계정 ID·키·버킷 |
| `PUBLIC_BASE_URL` | `MEDIA_HOST=tunnel` | cloudflared가 출력한 https 주소 |
| `ENABLE_SCHEDULER` | 상시 운영 | `1` 이어야 cron 잡이 돈다 |
| `THREADS_MOCK` | 개발 | `1` 이면 Threads API를 호출하지 않는다 |

Threads 액세스 토큰은 여기 없다. **DB `settings` 테이블에 있다** — 자동 갱신이 파일을 못 고치기 때문이다.

`.env.local` 은 git에서 제외돼 있다. 커밋하지 말 것.

---

## 4. 상시 실행 (Mac)

자동화는 서버가 떠 있는 동안만 돈다. 터미널에서 `npm start` 로 띄우면 터미널을 닫는 순간 죽으므로, 아래 둘 중 하나로 등록한다.

`.env.local` 에 **`ENABLE_SCHEDULER=1`** 이 있어야 잡이 등록된다. 실제로 등록됐는지는 설정 화면의 "스케줄러 잡" 카드에서 확인한다 (각 잡의 "다음 실행" 시각이 보이면 정상).

### 방법 A — pm2 (간단, 권장)

```bash
npm install -g pm2
cd ~/workspace/threads_auto        # 저장소를 clone 한 경로
npm run build

pm2 start npm --name threads-auto -- start
pm2 save                       # 현재 프로세스 목록을 저장
pm2 startup                    # 출력되는 sudo 명령을 그대로 복사해 실행 → 로그인 시 자동 시작
```

| 작업 | 명령 |
|---|---|
| 상태 | `pm2 status` |
| 로그 | `pm2 logs threads-auto` |
| 재시작 (코드·env 변경 후) | `npm run build && pm2 restart threads-auto` |
| 중지 | `pm2 stop threads-auto` |
| 등록 해제 | `pm2 delete threads-auto && pm2 save` |

**코드나 `.env.local` 을 바꿨으면 `npm run build` 를 먼저 하고 restart 해야 한다.** `pm2 restart` 만 하면 이전 빌드가 그대로 뜬다.

### 방법 B — launchd (pm2 없이, macOS 기본)

`~/Library/LaunchAgents/com.threadsauto.app.plist` 를 만든다.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.threadsauto.app</string>

  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/npm</string>
    <string>start</string>
  </array>

  <!-- plist 는 ~ 를 확장하지 않는다. 아래 3개 경로는 반드시 절대 경로로 바꿔 쓸 것.
       현재 경로는 `pwd` 로 확인한다. -->
  <key>WorkingDirectory</key>
  <string>/Users/<사용자명>/workspace/threads_auto</string>

  <key>EnvironmentVariables</key>
  <dict>
    <!-- launchd 는 로그인 셸을 거치지 않아 PATH 가 비어 있다. node 를 못 찾는 가장 흔한 원인. -->
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>NODE_ENV</key>
    <string>production</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>

  <key>StandardOutPath</key>
  <string>/Users/<사용자명>/workspace/threads_auto/data/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/<사용자명>/workspace/threads_auto/data/launchd.err.log</string>
</dict>
</plist>
```

```bash
npm run build
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.threadsauto.app.plist
launchctl print gui/$(id -u)/com.threadsauto.app | head -20      # 상태 확인
```

| 작업 | 명령 |
|---|---|
| 재시작 (빌드 후) | `launchctl kickstart -k gui/$(id -u)/com.threadsauto.app` |
| 중지·해제 | `launchctl bootout gui/$(id -u)/com.threadsauto.app` |
| 로그 | `tail -f data/launchd.err.log` |

`npm` 경로는 `which npm` 으로 확인해서 넣는다 (Intel Mac이면 `/usr/local/bin/npm`).

### ⚠️ 잠자기 주의

Mac이 잠들면 cron 잡이 **돌지 않고, 지나간 시각은 건너뛴다** (밀린 만큼 몰아서 실행하지 않는다). 하루 종일 켜 둘 수 없으면:

- 시스템 설정 → 배터리/전원 → "디스플레이가 꺼져 있을 때 자동으로 잠자기 방지" 켜기, 또는
- `caffeinate -s` 를 함께 띄워 두기

잠자기로 게시 시각을 놓치면 그 슬롯은 조용히 사라진다. 활동 로그에도 남지 않는다 (실행 자체가 안 됐으므로). 며칠 뒤 "왜 안 올라갔지" 싶으면 여기를 먼저 의심할 것.

### 잘 돌고 있는지 보는 법

1. <http://localhost:4830> 접속 — 홈에 오늘 예약/완료가 보인다
2. 설정 → 스케줄러 잡 — 잡마다 "다음 HH:MM" 배지가 있으면 등록된 상태
3. 활동 로그 → **오류만** — 최근 7일 오류가 0이면 정상
4. 설정 → Threads 토큰 — D-day와 "마지막 발급·갱신" 시각 확인

---

## 5. 자동으로 도는 잡 9개

시각은 모두 **한국 시간(Asia/Seoul)** 기준. 잡이 겹치면 이전 실행이 끝날 때까지 건너뛴다.

| 잡 | 주기 | 하는 일 |
|---|---|---|
| 하루 계획 | 매일 00:05 | 그날 올릴 개수(0~3, 설정 범위)와 시각을 추첨해 예약 슬롯을 만든다. 최소 90분 간격 |
| 본문 생성 | 5분마다 | 예약 시각이 된 슬롯에 페르소나 기반 글을 쓴다 → 승인 큐로 |
| 게시 | 2분마다 | 승인된 글을 올린다. 컨테이너 생성 → 30초 대기 → 상태 확인 → 게시 |
| 미디어 스캔 | 10분마다 | `media/inbox` 의 새 파일을 대장에 등록 |
| 사진 변형 | 30분마다 | gpt-image-2로 변형본을 **한 번에 1장씩** 미리 만든다 |
| 토큰 갱신 | 매일 09:00 | 만료 7일 이내면 액세스 토큰을 갱신 |
| 답글 확인 | 설정 주기 (기본 60분) | 내 글에 달린 답글을 수집 → 스팸 표시 → 되질문형 답글 초안 |
| 키워드 발굴 | 매일 10:20, 20:20 | 키워드로 남의 글을 찾아 댓글 초안 (**앱 심사 승인 시에만** 동작) |
| 지표 수집 | 6시간마다 (00:10, 06:10, 12:10, 18:10) | 팔로워·조회수 스냅샷과 최근 게시물 성과 기록 |

**사진 변형이 30분에 1장인 이유**: 실측 결과 gpt-image-2 편집 1장에 **약 114초, 약 $0.26** 이 든다. 게시 직전에 만들면 게시가 2분 늦어지고, 여러 장을 한꺼번에 만들면 Azure 쿼터(5장/분)에 걸린다. 그래서 미리 쌓아 둔다.

**지표 수집이 정시가 아니라 10분인 이유**: 다른 정시 잡과 API 호출이 겹치지 않게 밀어 둔 것이다.

---

## 6. 화면 9개

| 화면 | 무엇을 하는 곳 |
|---|---|
| 홈 | 오늘 예약·완료, 승인 대기 수, 팔로워 미니차트, API 쿼터, 토큰 D-day |
| 승인 큐 | 생성된 글·답글을 승인 / 수정 / 거절. 500자 카운터, 토픽 태그 편집 |
| 게시물 | 발행 이력과 성과. 스레드 이어쓰기 버튼, 퍼머링크 |
| 답글 관리 | 받은 답글. 스팸 배지와 근거 표시 — **숨기기는 수동 버튼** |
| 키워드 소통 | 앱 심사 미승인이면 안내 배너. 승인되면 후보 목록 + AI 점수 |
| 미디어 | inbox/used 갤러리, 브라우저 업로드, 변형 결과 원본 대조 |
| 분석 | 팔로워·조회수·좋아요 추이, 글의 결별 성과, 상위 게시물, 시간대별 반응, 링크 클릭 |
| 활동 로그 | 자동화가 무엇을 했고 어디서 실패했는지. 레벨 필터 |
| 설정 | 페르소나, 게시 빈도·시간대, 자동/승인 모드, 키워드, 토큰, 변형 프롬프트 |

기본은 **승인 모드**다. 생성된 글이 바로 올라가지 않고 승인 큐에서 기다린다. 설정에서 완전 자동으로 바꿀 수 있다.

---

## 7. 사진·비디오 넣는 법

```
media/inbox/       ← 여기에 넣는다
media/generated/   ← gpt-image-2 변형 결과
media/used/        ← 게시에 쓴 원본 (자동 이동)
```

- Finder로 `media/inbox` 에 복사하거나, 미디어 화면에서 업로드
- 사진은 **1회 사용 후 `used` 로 이동**한다. 같은 사진이 두 번 올라가지 않는다
- 이미지: JPEG·PNG, 8MB 이하. 폭이 320~1440px 밖이면 sharp가 맞춰 준다 (WEBP는 gpt-image-2가 안 받는다)
- 비디오: MOV·MP4, 1GB·5분 이하, 23~60FPS. **변형 없이 원본 그대로** 올라간다
- 변형이 콘텐츠 필터에 걸리면 원본을 그대로 올린다 (사진을 낭비하지 않는다). 활동 로그에 경고로 남는다

---

## 8. 데이터베이스

`data/app.db` (SQLite, WAL 모드). 이 파일 하나에 글·답글·지표·로그가 다 들어 있다.

```bash
# 백업 — 서버를 끄지 않아도 안전하다
sqlite3 data/app.db ".backup 'data/backup-$(date +%Y%m%d).db'"
```

WAL 모드라 `app.db-wal` / `app.db-shm` 이 함께 생긴다. 파일을 직접 복사할 거라면 셋 다 같이 복사하거나 위의 `.backup` 을 쓴다.

**⚠️ 스키마를 바꿨으면 개발 서버를 완전히 재시작해야 한다.** DB 커넥션이 `globalThis` 에 캐시돼 있어서, 돌고 있는 서버는 새 마이그레이션을 다시 실행하지 않는다. HMR로는 반영되지 않는다.

---

## 9. Threads API 제약 (알고 있어야 하는 것)

- **게시 250개 / 답글 1,000개 / 삭제 100개** (24시간 이동 윈도우). 홈 화면에서 사용량을 볼 수 있다
  - 스레드 이어쓰기는 답글로 취급돼 **답글 쿼터**에서 차감된다 (게시 쿼터가 아니다)
- **토큰은 60일**이다. 60일간 한 번도 갱신하지 않으면 **영구 만료되고 되살릴 수 없다.** 자동 갱신 잡이 매일 09:00에 확인하지만, 서버가 며칠 꺼져 있었다면 설정 화면의 D-day를 직접 볼 것
- 토큰 갱신은 **발급 후 24시간이 지나야** 가능하다 (API 제약)
- **앱 심사를 받기 전에는 모르는 사람 게시물에 답글을 달 수 없다.** 키워드 검색은 내 글만 반환하고, 멘션은 테스터 것만 반환한다. 그래서 초기 성장은 ① 좋은 글 + 토픽 태그 ② 받은 답글에 되질문 ③ 스레드 이어쓰기 세 축으로 간다. 키워드 발굴 잡은 승인을 자동 감지해 그때부터 동작한다
- 인사이트는 **누적값만** 준다. "이번 주에 얼마나 늘었나" 는 6시간마다 쌓는 스냅샷의 차이로 계산한다 → **수집을 오래 안 돌리면 추이 차트가 비어 보인다**
- 리포스트(`REPOST_FACADE`) 게시물은 지표가 빈 배열로 온다. 0이 아니라 "값 없음" 으로 저장한다
- 미디어 URL은 Meta가 직접 가져간다. 그래서 공개 URL이 필요하고, R2 presigned URL(6시간)을 쓴다

---

## 10. 문제가 생겼을 때

| 증상 | 확인할 것 |
|---|---|
| 글이 자동으로 안 올라간다 | ① `ENABLE_SCHEDULER=1` ② 설정 → 스케줄러 잡에 "다음 실행" 배지가 있나 ③ Mac이 잠들었나 ④ 승인 모드라 큐에서 기다리는 중인가 |
| 설정 → 스케줄러가 "설정됨 — 서버 재시작 후 실행" | env는 맞지만 이 프로세스에 등록이 안 된 상태. 재시작 |
| `Invalid redirect_uri` | Threads Tester **수락**을 했나 / 콜백 필드 3개를 다 채웠나 / 저장된 문자열과 `THREADS_REDIRECT_URI` 가 완전히 같나 (trailing slash 포함) |
| 토큰이 만료됐다고 나온다 | 만료된 토큰은 갱신 불가. User Token Generator로 새로 발급해 설정 화면에 붙여넣는다 |
| 게시가 `failed` | 게시물 화면의 오류 메시지를 본다. `INVALID_ASPEC_RATIO` 등은 미디어 스펙 문제, `FAILED_DOWNLOADING_VIDEO` 는 공개 URL 접근 실패 (R2 설정) |
| 사진 변형이 계속 실패 | 활동 로그에서 `contentFilter` 인지 확인. 정치인·공인·미성년자 포토리얼리스틱은 차단된다. 변형 프롬프트를 설정에서 조정 |
| 분석 차트가 비어 있다 | 스냅샷이 4개 미만이면 차트 대신 숫자로 보여 준다. 분석 화면의 "지금 수집" 을 몇 번 누르거나 며칠 기다린다 |
| 링크 클릭이 "알 수 없음" | 링크를 붙인 글이 아직 없다는 뜻. 쿠팡파트너스 링크를 올리기 전까진 정상 |
| launchd로 안 뜬다 | `data/launchd.err.log` 확인. 대개 PATH에 node가 없는 문제 |
| 스키마를 바꿨는데 반영이 안 된다 | 서버 완전 재시작 (8절) |

원인을 모르겠으면 **활동 로그 → 오류만** 을 먼저 본다. 자동화 실패는 전부 여기 남는다. API 응답 원문은 "상세 보기" 를 펼치면 그대로 나온다.

---

## 11. 디자인 시스템

`design-system/threads-auto/MASTER.md` 가 기준이다. 화면을 추가할 때 지킬 것:

- 색은 semantic 토큰만 (`globals.css`). raw hex 금지
- 아이콘은 Lucide만. 이모지 금지
- 상태는 색만으로 구분하지 않는다 — **아이콘 + 한국어 라벨**을 항상 붙인다
- 숫자는 `tnum` (tabular-nums)
- 터치 타깃 44×44px (`min-h-[44px] md:min-h-[32px]`)
- 트랜지션 150~300ms, `prefers-reduced-motion` 준수
- 차트: 시계열은 Line, 비교는 Bar. 시리즈는 **색 + 선 스타일**로 함께 구분. 데이터 4개 미만이면 차트 대신 숫자. 결측은 0이 아니라 **끊긴 선**으로
