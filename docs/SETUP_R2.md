# Cloudflare R2 셋업 — 이미지·비디오 호스팅

## 왜 이게 필요한가

Threads API는 **로컬 파일을 직접 업로드받지 않는다.** 컨테이너를 만들 때 `image_url` / `video_url` 에
URL을 넣어주면 **Meta 서버가 그 URL로 직접 접속해서 파일을 내려간다.**

```
내 맥의 사진 파일  →  (공개 URL 필요)  →  Meta 서버가 fetch  →  Threads에 게시
```

그래서 게시 시점에 **인터넷에서 접근 가능한 임시 URL**이 있어야 한다. 브라우저에서 파일을 선택해
바로 올리는 방식은 공식 API에 존재하지 않는다.

R2를 쓰는 이유는 하나다: **내 맥이 자고 있거나 꺼져 있어도 URL이 살아있다.**
터널 방식(cloudflared/ngrok)은 맥이 sleep에 들어가거나 네트워크가 바뀌면 Meta의 fetch가 실패하는데,
이게 24/7 자동 게시의 가장 흔한 실패 원인이다.

**공개 버킷을 만들지 않는다.** `@aws-sdk/s3-request-presigner` 로 **6시간 만료 presigned URL**을 발급해서
그것만 Meta에 넘긴다. 게시가 끝나면 객체를 지운다(재fetch 여유를 위해 10분 지연 삭제).
URL이 유출돼도 알아서 만료되고, r2.dev 공개 도메인이나 커스텀 도메인도 필요 없다.

무료 한도는 **저장 10GB/월 + Class A 100만·Class B 1000만 요청/월**이고 **송신(egress) 요금이 없다.**
하루 사진 몇 장 수준으로는 절대 넘지 않는다.

> ⚠️ **R2를 처음 활성화할 때 결제수단(신용카드) 등록을 요구할 수 있다.**
> 무료 한도 안에서는 청구되지 않지만, 카드 등록 자체가 싫으면 아래 "대안: 터널" 절을 보라.

---

## 1. 버킷 만들기

1. https://dash.cloudflare.com 로그인 (계정 없으면 무료 가입)
2. 좌측 **R2 Object Storage** → **Create bucket**
3. 이름: `threads-media`
4. Location: **Automatic** (또는 APAC)
5. **Public access는 켜지 않는다.** presigned URL을 쓰기 때문에 비공개가 맞다.
   - "Allow Access" / `r2.dev` 하위 도메인 토글은 **끈 채로 둔다.**
   - Cloudflare가 r2.dev를 "development only, rate-limited"로 명시하고 있어서 운영에 쓰면 안 된다.

## 2. API 토큰 발급

1. R2 개요 화면 우측 **API → Manage API tokens** (또는 R2 → API 토큰)
2. **Create API token**
3. 설정:
   - Token name: `threads-auto`
   - Permissions: **Object Read & Write**
   - Specify bucket: **`threads-media` 만** 선택 (계정 전체 권한을 주지 않는다)
   - TTL: 무기한(기본)
4. **Create Token** 을 누르면 화면에 아래 값이 표시된다. **이 화면을 벗어나면 다시 볼 수 없다.**
   - **Access Key ID**
   - **Secret Access Key**
   - S3 엔드포인트 (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`) — 여기서 `ACCOUNT_ID` 를 뽑는다

`ACCOUNT_ID` 는 Cloudflare 대시보드 URL(`dash.cloudflare.com/<account_id>/...`)이나
R2 개요 화면 우측의 **Account ID** 에서도 확인할 수 있다.

## 3. `.env.local` 채우기

```
MEDIA_HOST=r2
R2_ACCOUNT_ID=<32자 16진수>
R2_ACCESS_KEY_ID=<2단계에서 복사>
R2_SECRET_ACCESS_KEY=<2단계에서 복사>
R2_BUCKET=threads-media
```

`R2_PUBLIC_URL` 같은 값은 없다. presigned URL을 매번 발급하기 때문이다.
값을 바꾼 뒤에는 **서버를 재시작**해야 반영된다.

## 4. 확인

대시보드 **설정 → 연동 상태** 에서 `Cloudflare R2` 가 **설정됨**(초록)으로 바뀌면 된다.
실제 업로드는 **미디어** 화면에서 사진 한 장을 넣고 게시를 한 번 돌려보면 검증된다 (Phase 3).

---

## 대안: cloudflared 터널 (임시 검증용)

R2 셋업을 미루고 파이프라인부터 확인하고 싶을 때만 쓴다. 상시 운영에는 쓰지 않는다.

```bash
brew install cloudflared

# 별도 터미널에서 켜 두고, 출력되는 https 주소를 복사한다
cloudflared tunnel --url http://localhost:4830
#  → https://xxxx-yyyy-zzzz.trycloudflare.com
```

터널은 **앱이 자동으로 띄우지 않는다.** 위 명령을 직접 실행한 뒤 `.env.local` 에
두 줄을 넣고 앱을 재시작한다:

```
MEDIA_HOST=tunnel
PUBLIC_BASE_URL=https://xxxx-yyyy-zzzz.trycloudflare.com
```

그러면 게시할 때 `이미지 URL` 로 `{PUBLIC_BASE_URL}/api/media/serve?...` 형태의
**HMAC 서명 + 6시간 만료** 링크가 나가고, Meta가 그 주소로 파일을 가져간다.
서명이 없으면 터널 주소만 알아도 `media/` 전체가 열리므로 서명은 생략할 수 없다.

한계:
- 맥이 sleep에 들어가면 URL이 죽는다 → 예약 게시가 실패한다
- 재실행할 때마다 도메인이 바뀐다
- 비디오처럼 fetch가 오래 걸리는 파일에서 특히 불안정하다

**ngrok은 쓰지 않는다.** 무료 티어 전송량이 월 1GB라 비디오 하나로 소진되고,
인터스티셜 경고 페이지를 우회하려면 `ngrok-skip-browser-warning` 헤더가 필요한데
**요청 주체가 Meta 서버라 헤더를 붙일 방법이 없다.**

---

## 미디어 파일 규격 (Threads 제약)

앱이 `sharp` 로 자동 리사이즈하지만, 원본이 아래를 크게 벗어나면 품질이 떨어진다.

| | 제약 |
|---|---|
| 이미지 | JPEG·PNG, **8MB 이하**, 폭 **320~1440px**, 종횡비 10:1 이하 |
| 비디오 | MOV·MP4, **1GB 이하**, **5분 이하**, 23~60FPS |

비디오는 변형 없이 원본 그대로 게시된다. 이미지는 `media/inbox` 에 넣으면
gpt-image-2가 색감·빛만 다듬은 뒤(얼굴·체형·옷은 유지) 게시하고, 원본은 `media/used` 로 옮겨진다.
안전 필터에 걸리면 **원본 사진을 그대로 올리는 폴백**이 동작하므로 사진이 낭비되지 않는다.

파일은 Finder로 `media/inbox` 에 넣어도 되고(10분마다 스캔) 대시보드 미디어 화면에서 업로드해도 된다.
