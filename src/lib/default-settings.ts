/**
 * 설정의 기본값 + 타입 정의.
 * DB 시딩(lib/db)과 읽기 헬퍼(lib/settings)가 모두 참조하므로 순환 의존을 피해 별도 파일로 둔다.
 * DB에 키가 없을 때도 여기 값으로 폴백하기 때문에, 설정 키를 추가할 땐 여기만 고치면 된다.
 */
export type Settings = {
  auto_publish: boolean
  posts_per_day_min: number
  posts_per_day_max: number
  active_hours_start: number
  active_hours_end: number
  min_gap_minutes: number
  reply_check_interval_min: number
  /**
   * 일반글의 사진·영상 글, 질문글, 승무원 소재 글 — 각각 `*_every_days` 일에 `*_count` 개 (일수 0 이면 끈다).
   * 2026-11-28 사용자: 비율(글마다 확률)로 정하니 사진 글이 며칠씩 안 나왔다 — 쿠팡글처럼 'N일에 M개' 로.
   * 계획 때 일반글 자리에 고르게 나눠 표시하고(planner.ts SLOT_FLAGS), 글을 쓸 때 그 표시를 따른다.
   * 사진 자리에 쓸 사진이 없으면 글만. 질문글이 답글을 가장 많이 끌어오고, 승무원 글이 반응이 가장 좋다 (2026-11-09 검토).
   */
  media_every_days: number
  media_count: number
  question_every_days: number
  question_count: number
  crew_every_days: number
  crew_count: number
  /**
   * 쿠팡파트너스 상품글 — `coupang_every_days` 일에 `coupang_count` 개 (일수 0 이면 끈다). 하루 글 수 안에서 놓고,
   * 많이 보는 시간대에 먼저 놓는다 (coupang/timing.ts). 2026-11-17 사용자: 글 비율(N개 중 1개)은 바꾼 개수가 바로
   * 반영되지 않아서 날짜 기준으로 바꿨다. 나누는 방식은 planner.ts coupangShare.
   */
  coupang_every_days: number
  coupang_count: number
  /**
   * '승무원만 아는 기내 TMI' 시리즈 — `cabin_every_days` 일에 `cabin_count` 개 (일수 0 이면 끈다). 소재는 cabin-series.ts 의 목록에서
   * 고른다 (2026-11-19 사용자: 2일에 한 번. 2026-12-06 사용자: 질문글처럼 'N일에 M개' 로)
   */
  cabin_every_days: number
  cabin_count: number
  /** 기내 TMI 시리즈가 어느 글에 어느 소재를 썼는지 (JSON). 같은 소재를 다시 쓰지 않게 한다 */
  cabin_series_log: string
  /** 하루 계획에서 일반글 한 자리를 저녁(20:00~22:30)에 먼저 놓는다 (2026-11-19 사용자 — 저녁 글이 댓글이 가장 많았다) */
  evening_slot: boolean
  /**
   * 하루 계획에서 일반글을 고르게 펼친다 — 남은 시간을 구간으로 나눠 빈 구간마다 하나씩, 22:30 까지만
   * (2026-11-22 사용자: 일반글 세 자리가 모두 18시 뒤에 몰렸다). 끄면 07~24시 전체에서 무작위로 뽑던 예전 동작이다
   */
  spread_slots: boolean
  /**
   * '스하리 N명 프로젝트' 글 — `shari_every_days` 일에 `shari_count` 개 (일수 0 이면 끈다). 점심 전후·저녁에 놓는다
   * (2026-11-10 사용자: 1~2일에 한 번. 2026-12-06 사용자: 질문글처럼 'N일에 M개' 로)
   */
  shari_every_days: number
  shari_count: number
  image_variation_prompt: string
  image_variation_enabled: boolean
  /**
   * 게시 전 사진 검사(media-screener) 사용 여부.
   *
   * 끄면 inbox 의 사진이 검사 없이 곧바로 게시 풀로 넘어간다 — 예전 동작이다.
   * Claude 키가 없을 때도 같은 경로를 타므로, 검사 때문에 게시가 멈추는 일은 없다.
   */
  media_screen_enabled: boolean
  /**
   * 사진 자동 검사(미검사 사진을 매일 정한 시각에 검사) — 게시글·댓글 자동화와 따로 켜고 끈다 (2026-11-13 사용자).
   * 끄면 미디어 화면의 '사진 검사' 버튼으로만 검사한다. media_screen_enabled(검사를 거쳐야 쓸 수 있다)와는 다르다.
   */
  media_screen_auto: boolean
  /** 사진 자동 검사 시각 'HH:MM' (한국 시간). 그 시각에 맥이 잠들어 있었으면 그날 깨어난 뒤 한 번 돈다 */
  media_screen_time: string
  /** 사진 자동 검사를 마지막으로 돌린 날 (YYYY-MM-DD) — 하루 한 번만 돌게 */
  media_screen_last_date: string
  /** 기본 항목 외에 추가로 막고 싶은 것. 검사 프롬프트 뒤에 그대로 붙는다. */
  media_screen_extra_rules: string
  /**
   * 승인 큐 "AI 생성" 패널에서 마지막으로 고른 값. 고를 때마다 저장되고 다음에 패널을
   * 열면 그대로 잡혀 있다 — 첨부를 '자동' 으로 바꿔 놨는데 새로고침하면 '텍스트만' 으로
   * 돌아가는 일을 없앤다. 빈 문자열은 "서버가 고른다" 는 뜻이다 (angle·voice).
   */
  generate_angle: string
  generate_voice: string
  generate_media: string
  /** 터널 모드에서 미디어 서빙 URL 에 서명하는 비밀키. 최초 사용 시 자동 생성된다. */
  media_signing_secret: string
  /**
   * daily-planner 가 마지막으로 계획을 세운 날 ('YYYY-MM-DD', Asia/Seoul).
   * 서버를 재시작할 때마다 하루 개수를 다시 추첨하지 않기 위한 멱등 키다.
   */
  last_planned_date: string
  /** 그날 뽑은 하루 글 수 (최소~최대 사이 무작위). 스케줄링 관리의 진행 현황이 '오늘 목표' 로 보여 준다. -1 이면 기록 없음 */
  last_planned_target: number
  /**
   * reply-monitor 가 마지막으로 답글을 확인한 시각 (ISO UTC).
   *
   * cron 표현식은 등록 시점에 고정되는데 `reply_check_interval_min` 은 사용자가 바꿀 수
   * 있다. 그래서 잡은 짧은 주기로 깨어나 이 값과 설정을 비교해 실제 실행 여부를 정한다.
   */
  last_reply_check_at: string
  /**
   * variation-maker 가 다음에 사진 1장을 대기열에 넣을 시각 (ISO UTC). 넣을 때마다 11~15분 뒤
   * 초 단위 무작위로 다시 정한다. 서버를 재시작해도 간격이 이어지게 DB 에 둔다. 비어 있으면 곧바로 넣는다.
   */
  variation_next_at: string
  /**
   * 사진 자동 변형 스위치 (미디어 메뉴, 2026-11-17 사용자). image_variation_enabled 는 변형 기능 자체(수동 포함)이고,
   * 이것은 스케줄러가 알아서 한 장씩 넣는 것만 켜고 끈다.
   */
  variation_auto: boolean
  /** 자동 변형 간격 (분). 매번 이 사이에서 초 단위로 무작위로 고른다 */
  variation_gap_min: number
  variation_gap_max: number
  /** 간격 없이 한 장이 끝나면 바로 다음 장을 넣는다 */
  variation_continuous: boolean
  /**
   * 페르소나를 바꾼 시각 (ISO UTC). 이보다 앞의 글·답글은 최근 글·반응 좋은 글·최근 답글로 프롬프트에 넣지 않는다
   * (2026-12-13 대개편 — 승무원 시절 글이 새 아빠 페르소나 글의 본보기로 들어갔다). 비어 있으면 거르지 않는다.
   */
  persona_since: string
  /** 글 생성기가 최근에 고른 소재 영역 (JSON 배열, 최근 것이 앞). 같은 영역이 연달아 나오지 않게 쉰다 */
  recent_topic_areas: string
  threads_access_token: string
  threads_user_id: string
  threads_username: string
  token_expires_at: string
  token_obtained_at: string
  /** 토큰 저장·삭제 의도가 바뀌면 증가한다. 오래된 비동기 결과의 저장을 막는다. */
  token_revision: number
  /** 실제 자격 증명 교체·재검증 세대. 실패한 저장 의도와 별도로 유지한다. */
  token_credential_revision: number
  /** 갱신 API는 성공했지만 후속 검증이 끝나지 않은 비활성 후보 (비밀값). */
  token_refresh_candidate: string
  /** 현재 자격 증명에 대한 API 중단 상태 (JSON). */
  api_pause_state: string
  /**
   * Meta 가 `API access blocked.` 를 돌려주기 시작한 시각 (ISO UTC). 정상 응답을 한 번
   * 받으면 다시 비워진다.
   *
   * 왜 저장하는가: 차단 상태에서는 토큰이 멀쩡해 보인다(만료일도 그대로다). 그래서
   * 헤더에는 "토큰 D-53" 이 떠 있는데 게시·수집·답글이 전부 조용히 실패한다. 어느 화면에서든
   * "지금 Meta 가 막고 있다" 를 보여 주려면 마지막 관측 결과를 기억해야 한다.
   */
  api_blocked_at: string
  /*
   * 운영 스위치 — 예전에는 .env.local 의 ENABLE_SCHEDULER / THREADS_MOCK / MEDIA_HOST /
   * PUBLIC_BASE_URL / IMAGE_PROVIDER / FTLLAB_IMAGE_DEPLOYMENTS 였다. 설정 화면에서 바로
   * 바꾸도록 DB 로 옮겼다 (2026-10-30). 키·비밀값은 여전히 .env.local 에 둔다.
   */
  /** 스케줄러를 돌릴지. 바꾸면 서버 재시작 없이 즉시 잡을 등록·해제한다 */
  scheduler_enabled: boolean
  /**
   * 댓글 자동화 스위치 — 댓글 수집·답글 초안·자동 게시 (2026-11-08 사용자: 게시글 자동화와 따로 켜고 끈다).
   * scheduler_enabled 는 이제 '게시글 자동화' (계획·글쓰기·게시·사진 준비) 스위치다. 둘 중 하나라도 켜져 있으면 스케줄러가 돈다
   */
  reply_scheduler_enabled: boolean
  /** true 면 Threads API 를 부르지 않고 가짜 응답으로 동작한다 */
  threads_mock: boolean
  /** 사진 공개 URL 을 만드는 방식: 'r2' (Cloudflare R2) | 'tunnel' (cloudflared quick tunnel) */
  media_host: string
  /** media_host='tunnel' 일 때 cloudflared 가 출력한 https 주소 */
  public_base_url: string
  /** 이미지 편집 경로: 'ftllab' (APIM 게이트웨이) | 'azure' (리소스 직접) */
  image_provider: string
  /** 게이트웨이 배포명 (쉼표 구분). 첫 번째가 기본 */
  image_deployments: string
  /*
   * 댓글 자동화 (2026-11-01). 수집·스팸 판정은 원래 자동이었고, 아래는 그 뒤 단계다.
   */
  /** 댓글을 수집한 뒤 답글 초안을 자동으로 만든다. 끄면 댓글 관리 화면의 버튼으로만 만든다 */
  reply_auto_draft: boolean
  /**
   * 자동으로 만든 초안을 승인 없이 게시 대기열에 넣는다. 검토 경고가 붙은 초안·목업은 제외한다.
   * 글의 자동 게시 모드(auto_publish)와는 따로다.
   */
  reply_auto_publish: boolean
  /** 댓글을 볼 기간 — 게시한 지 이 일수 안의 글 */
  reply_lookback_days: number
  /** 답글 사이 쉬는 시간 (분, 이 사이에서 무작위) */
  reply_gap_min_minutes: number
  reply_gap_max_minutes: number
}

/**
 * 클라이언트로 절대 넘기면 안 되는 키.
 *
 * 이게 필요한 이유: 서버 컴포넌트가 클라이언트 컴포넌트에 넘긴 props 는 RSC 페이로드로
 * **HTML 안에 평문 직렬화**된다. `settings` 객체를 통째로 넘기면 페이지 소스를 열어보는
 * 것만으로 토큰이 노출된다. 그래서 화면으로 나가는 경로는 항상 `publicSettings()` 를 거친다.
 *
 * - `threads_access_token`: 계정 게시 권한 그 자체
 * - `media_signing_secret`: 미디어 서빙 URL 의 HMAC 키. 유출되면 임의 경로에 유효한
 *   서명을 만들어 로컬 파일을 읽을 수 있다
 */
export const SECRET_SETTING_KEYS = ['threads_access_token', 'media_signing_secret', 'token_refresh_candidate'] as const

/** 시크릿을 제외한 설정. 클라이언트 컴포넌트 props 로 쓸 수 있는 유일한 형태다. */
export type PublicSettings = Omit<Settings, (typeof SECRET_SETTING_KEYS)[number]>

export const DEFAULT_SETTINGS: Settings = {
  auto_publish: false, // false = 승인 모드
  posts_per_day_min: 0,
  posts_per_day_max: 3,
  active_hours_start: 8, // 08:00 (Asia/Seoul)
  active_hours_end: 23, // 23:00
  min_gap_minutes: 90, // 게시 간 최소 간격 — 연달아 올려 스팸처럼 보이는 것을 막는다
  reply_check_interval_min: 60,
  // 하루 일반글이 3개 안팎일 때 예전 비율(사진 50%, 질문 25%, 승무원 25%)과 비슷하게 (2026-11-28 바꿀 때 값)
  media_every_days: 3, // 3일에
  media_count: 4, // 4개
  question_every_days: 3,
  question_count: 2,
  crew_every_days: 3,
  crew_count: 2,
  coupang_every_days: 1, // 1일에
  coupang_count: 1, // 1개
  shari_every_days: 2,
  shari_count: 1,
  evening_slot: true,
  spread_slots: true,
  cabin_every_days: 2,
  cabin_count: 1,
  cabin_series_log: '',

  image_variation_prompt:
    '이 사진의 인물, 구도, 배경을 그대로 유지하면서 색감과 빛만 자연스럽게 다듬어 주세요. ' +
    '인물의 얼굴, 체형, 옷차림은 절대 바꾸지 마세요. 텍스트나 워터마크를 넣지 마세요.',
  image_variation_enabled: true,
  media_screen_enabled: true,
  media_screen_auto: true,
  media_screen_time: '03:40',
  media_screen_last_date: '',
  media_screen_extra_rules: '',
  generate_angle: '',
  generate_voice: '',
  generate_media: 'none',
  media_signing_secret: '', // 비어 있으면 media-host 가 랜덤 생성해 저장한다
  last_planned_date: '', // 비어 있으면 첫 부팅 시 오늘 계획을 세운다
  last_planned_target: -1,
  last_reply_check_at: '', // 비어 있으면 첫 주기에 곧바로 확인한다
  variation_next_at: '',
  variation_auto: false,
  variation_gap_min: 11,
  variation_gap_max: 15,
  variation_continuous: false,
  recent_topic_areas: '',
  persona_since: '',
  threads_access_token: '',
  threads_user_id: '',
  threads_username: '',
  token_expires_at: '',
  token_obtained_at: '',
  token_revision: 0,
  token_credential_revision: 0,
  token_refresh_candidate: '',
  api_pause_state: '',
  api_blocked_at: '', // 비어 있으면 차단이 관측되지 않은 상태
  scheduler_enabled: false, // 켜기 전에는 예약·생성·게시가 자동으로 돌지 않는다
  reply_scheduler_enabled: false, // 켜기 전에는 댓글을 자동으로 모으지 않는다
  threads_mock: false,
  media_host: 'r2',
  public_base_url: '',
  image_provider: 'ftllab',
  image_deployments: 'gpt-image-2.5-sunburst,gpt-image-2.5-flare',
  reply_auto_draft: false,
  reply_auto_publish: false, // 답글은 되돌릴 수 없어 기본은 승인 거침
  reply_lookback_days: 14,
  reply_gap_min_minutes: 1,
  reply_gap_max_minutes: 3,
}
