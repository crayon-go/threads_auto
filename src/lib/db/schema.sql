-- Threads Auto 스키마
-- 이 파일은 IF NOT EXISTS 로만 구성해 매 부팅마다 안전하게 재실행된다(멱등).
-- 컬럼 추가 등 변경은 src/lib/db/index.ts 의 migrations 배열에 넣는다.

PRAGMA foreign_keys = ON;

-- 작성자 페르소나 (현재는 1개만 사용)
CREATE TABLE IF NOT EXISTS personas (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT    NOT NULL,
  age                 INTEGER,
  job                 TEXT,
  tone                TEXT,               -- 말투 지침
  interests           TEXT,               -- 관심사 (콤마 구분)
  bio                 TEXT,               -- 배경 서사
  system_prompt_extra TEXT,               -- 프롬프트에 그대로 덧붙일 추가 지침
  updated_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- 설정 (값은 JSON 문자열)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 게시물 / 답글 / 스레드 이어쓰기
CREATE TABLE IF NOT EXISTS posts (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  type                 TEXT NOT NULL CHECK (type IN ('post','reply','self_thread')),
  status               TEXT NOT NULL CHECK (status IN ('draft','pending','approved','publishing','published','failed','rejected')),
  text                 TEXT NOT NULL DEFAULT '',
  media_type           TEXT NOT NULL DEFAULT 'TEXT' CHECK (media_type IN ('TEXT','IMAGE','VIDEO','CAROUSEL')),
  topic_tag            TEXT,              -- 1~50자, '.'/'&' 불가. 게시물당 1개
  link_attachment      TEXT,              -- media_type='TEXT' 에서만 사용 가능
  reply_to_threads_id  TEXT,              -- 답글/이어쓰기 대상 미디어 ID
  parent_post_id       INTEGER REFERENCES posts(id) ON DELETE SET NULL,  -- 이어쓰기 원글
  threads_container_id TEXT,              -- 컨테이너 24h 유효 → 재시도 시 재사용
  threads_media_id     TEXT,
  permalink            TEXT,
  threads_removed_at   TEXT,              -- Threads 에서 지워졌고 다시 올린 글도 없음을 확인한 시각
  scheduled_at         TEXT,              -- ISO8601 (UTC)
  published_at         TEXT,
  attempt_count        INTEGER NOT NULL DEFAULT 0,
  error                TEXT,
  angle                TEXT,              -- 글의 결(question/daily/...). 어느 결이 잘 먹혔는지 분석용
  voice                TEXT,              -- 말투(chat/casual/scene). 어느 말투가 잘 먹혔는지 분석용
  point                TEXT,              -- 모델이 스스로 요약한 "이 글의 한 줄". 승인 전에 사람이 보는 검증용
  generated_by         TEXT,              -- 'ai' | 'mock' | NULL(사람이 직접 씀)
  reject_reason        TEXT,              -- 거절할 때 사람이 적은 사유. 다음 생성 프롬프트에 "이런 글은 쓰지 마라" 로 들어간다
  content_revision     INTEGER NOT NULL DEFAULT 0,
  generation_token     TEXT,
  generation_started_at TEXT,
  publish_requested_at TEXT,              -- '바로 게시' 를 눌러 게시 대기열에 있다. 서버가 뒤에서 하나씩 올린다
  publish_request_revision INTEGER,       -- 요청할 때의 내용 판. 그 사이 바뀌었으면 올리지 않는다
  publish_error        TEXT,              -- 대기열에서 올리지 못한 이유. 다음 요청 때 지운다
  publish_started_at   TEXT,              -- 대기열에서 지금 올리는 중 (한 번에 하나만)
  publish_request_auto INTEGER NOT NULL DEFAULT 0, -- 1 이면 스케줄러가 넣은 자동 게시 — 게시 가능 시간 밖에서는 아침까지 기다린다
  asks_back    INTEGER NOT NULL DEFAULT 0, -- 1 이면 상대에게 되묻는 질문으로 끝낸 답글. 상대가 답하면 한 번 더 답한다
  topic_group          INTEGER,           -- 같은 주제를 스타일만 바꿔 쓴 글 묶음 (첫 글의 id). 하나를 승인하면 나머지는 지운다
  style_id             INTEGER,           -- writing_styles.id — 이 글의 스타일
  candidate_batch      INTEGER,           -- 후보 묶음 (candidate_batches.id). 고른 글은 비우고 남은 후보는 삭제한다
  candidate_ready      INTEGER NOT NULL DEFAULT 1,
  container_fingerprint TEXT,
  publication_uncertain INTEGER NOT NULL DEFAULT 0,
  content_checked_at   TEXT,              -- 본문 작성·재생성·사용자 재확인 시각
  publish_checked_at   TEXT,              -- 대기열에서 마지막으로 확인한 시각
  publish_dispatched_at TEXT,             -- 실제 전송 직전 기록. 대기열 확인 시각과 구분
  theme                TEXT,              -- 예전 글의 소재 표시 (지금은 쓰지 않는다)
  kind                 TEXT,              -- 'coupang' 이면 쿠팡파트너스 상품글 (본글). 대가성 문구와 링크는 이어쓰기로 따로 단다
  slot_plan            TEXT,              -- 일반글 예약 자리의 표시 JSON 배열 — photo·question (2026-11-28). 예전 자리는 NULL
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_posts_status       ON posts(status);
CREATE INDEX IF NOT EXISTS idx_posts_scheduled_at ON posts(scheduled_at);
CREATE INDEX IF NOT EXISTS idx_posts_media_id     ON posts(threads_media_id);

-- 쿠팡파트너스 상품글 — 본글(posts.kind='coupang') 하나에 고른 상품 하나. 링크 이어쓰기는 본글이 올라간 뒤 만든다
CREATE TABLE IF NOT EXISTS coupang_posts (
  post_id        INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  keyword        TEXT,                  -- 쿠팡 검색어
  angle          TEXT,                  -- baby | food | snack | chef | deal (coupang/angles.ts)
  hook           TEXT,                  -- 첫 줄 훅 (picker.ts COUPANG_HOOKS). 훅별 반응을 비교한다
  product_id     INTEGER,
  item_id        INTEGER,
  vendor_item_id INTEGER,
  title          TEXT,                  -- 쿠팡 상품명
  image          TEXT,                  -- 쿠팡 썸네일 주소 (관리 화면에서만 보여 준다)
  sales_price    INTEGER,               -- 고를 때의 가격. 바뀔 수 있어 본문에는 쓰지 않는다
  rating_average REAL,
  rating_count   INTEGER,
  url            TEXT,                  -- 쿠팡파트너스 단축 링크 https://link.coupang.com/a/…
  reason         TEXT,                  -- 왜 이 상품인지 (AI)
  sub_id         TEXT,                  -- 링크 꼬리표 (thN) — 실적에서 이 글의 클릭·주문을 가른다 (2026-12-03 Open API)
  extra_url      TEXT,                  -- 링크 이어쓰기에 같이 다는 '오늘 특가 모음'(골드박스) 단축 링크
  format         TEXT,                  -- NULL 상품 하나 · 'list' 상품 셋을 묶은 리스트형 (2026-12-14)
  link_note      TEXT,                  -- 링크 댓글에 붙이는 상품명·가격대·아쉬운 점 (상품 하나일 때)
  items_json     TEXT,                  -- 리스트형의 상품 셋 [{productId,title,name,price,url,downside}]
  link_post_id   INTEGER REFERENCES posts(id) ON DELETE SET NULL,  -- 대가성 문구 + 링크 이어쓰기
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_coupang_posts_product ON coupang_posts(product_id);

-- 쿠팡파트너스 기간별 리포트 — 날짜별 클릭·주문·매출·수익. 네이버 블로그와 같은 계정이라 블로그 실적도 들어간다
CREATE TABLE IF NOT EXISTS coupang_daily_report (
  day        TEXT PRIMARY KEY,          -- YYYY-MM-DD (쿠팡 기준 날짜)
  clicks     INTEGER NOT NULL DEFAULT 0,
  orders     INTEGER NOT NULL DEFAULT 0,
  gmv        INTEGER NOT NULL DEFAULT 0, -- 매출 (원)
  commission INTEGER NOT NULL DEFAULT 0, -- 수익 (원)
  fetched_at TEXT NOT NULL
);

-- 잘 읽히는 일반글 밑에 다는 관련 쿠팡 링크 (2026-12-03). 한 글은 한 번만 본다 — 달지 않은 글도 남긴다 (url NULL)
CREATE TABLE IF NOT EXISTS coupang_related (
  post_id      INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  sub_id       TEXT NOT NULL,           -- 링크 꼬리표 thr{글번호}
  keyword      TEXT,
  product_id   INTEGER,
  title        TEXT,
  url          TEXT,                    -- 단 링크. 달지 않았으면 NULL
  line         TEXT,                    -- 링크 위 한 줄
  reason       TEXT,                    -- 달거나 달지 않은 이유
  link_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL
);

-- 쿠팡파트너스 꼬리표(subId)별 실적 — 날짜·꼬리표마다. 꼬리표가 붙은 것만 Threads 쿠팡글의 링크다 (2026-12-03)
CREATE TABLE IF NOT EXISTS coupang_subid_report (
  day        TEXT NOT NULL,
  sub_id     TEXT NOT NULL,
  clicks     INTEGER NOT NULL DEFAULT 0,
  orders     INTEGER NOT NULL DEFAULT 0,
  gmv        INTEGER NOT NULL DEFAULT 0,
  commission INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (day, sub_id)
);

-- 쿠팡파트너스 상품별 실적 (최근 30일, 받을 때마다 통째로 바꾼다). 주문이 난 상품만 나온다
CREATE TABLE IF NOT EXISTS coupang_product_report (
  product_id   INTEGER NOT NULL,
  title        TEXT,
  clicks       INTEGER,
  orders       INTEGER NOT NULL DEFAULT 0,
  gmv          INTEGER NOT NULL DEFAULT 0,
  commission   INTEGER NOT NULL DEFAULT 0,
  period_start TEXT,
  period_end   TEXT,
  fetched_at   TEXT NOT NULL
);

-- 스타일 사전 — 같은 주제를 다른 스타일로 쓸 때 고른다. AI 가 새 스타일을 만들면 여기에 더한다 (source='ai')
CREATE TABLE IF NOT EXISTS writing_styles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,             -- 모델에게 주는 스타일 설명 (말투·이모지·길이·끝맺음)
  source      TEXT NOT NULL DEFAULT 'seed',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- 처음 쓰는 스타일 (마이그레이션 33 과 같다). 이름이 이미 있으면 건드리지 않는다
INSERT OR IGNORE INTO writing_styles(name, description) VALUES
  ('담백한 한두 줄', '두세 문장 안에 끝낸다. 꾸밈 없이 사실과 생각만. 이모지 없음.'),
  ('친구한테 수다', '반말로 친구에게 말하듯. ㅋㅋ나 ..을 자연스럽게, 이모지는 0~1개.'),
  ('혼잣말 메모', '나한테 하는 말처럼 짧게 끊어 쓴다. 음슴체 섞어서. 이모지 없음.'),
  ('장면 묘사', '그 순간 보인 것·들린 것을 먼저 쓰고 생각은 한 줄만. 이모지 없음.'),
  ('질문으로 끝맺기', '내 이야기를 짧게 하고 읽는 사람에게 진짜 궁금한 것 하나를 묻는다. 이모지 0~1개.'),
  ('목록 정리', '줄바꿈으로 항목 2~4개를 나열한다 (가운데점 대신 - 사용). 마지막에 한마디. 이모지 0~1개.'),
  ('솔직 고백', '부끄럽거나 잘 안 된 일을 털어놓는다. 자책하지 않고 담담하게. 이모지 없음.'),
  ('감탄 위주', '짧은 감탄으로 시작해 들뜬 말투로. 이모지 1~2개.'),
  ('존댓말 다정', '해요체로 부드럽게. 읽는 사람에게 말 거는 느낌. 이모지 0~1개.'),
  ('반전 한 줄', '평범하게 시작해서 마지막 줄에서 살짝 웃긴 반전. 이모지 0~1개.'),
  ('숫자 한 줄 기록', '시간·횟수 같은 확인된 숫자 하나를 중심으로 짧게 기록. 이모지 없음.'),
  ('긴 생각 정리', '문단 2~3개로 생각을 조금 길게 풀어 쓴다 (300자 안). 이모지 없음.');

-- 스타일 선택 기록 — 어떤 상황(결·사진·주제)에서 어떤 스타일을 골랐는지. 선호 분석용
CREATE TABLE IF NOT EXISTS style_choices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id     INTEGER,                   -- 글은 지워질 수 있어 외래키를 걸지 않는다
  topic_group INTEGER,
  style_id    INTEGER REFERENCES writing_styles(id),
  outcome     TEXT NOT NULL,             -- chosen(승인) | not_chosen(같은 주제의 다른 스타일을 승인함) | deleted(사람이 지움)
  angle       TEXT,
  media_type  TEXT,
  topic_tag   TEXT,
  point       TEXT,
  at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- 지운 주제 — 사람이 지운 AI 글의 한 줄 요약. 다음 생성에 "이 소재는 또 쓰지 않는다" 로 들어간다
CREATE TABLE IF NOT EXISTS discarded_topics (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  point      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- 글 후보 묶음 — 메시지 승인 큐에서 한 번에 여러 개 만들고 하나를 고른다 (posts.candidate_batch 가 가리킨다)
CREATE TABLE IF NOT EXISTS candidate_batches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  requested   INTEGER NOT NULL,
  made        INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  stage       TEXT NOT NULL DEFAULT 'queued',
  stage_started_at TEXT,
  cancel_requested_at TEXT,
  started_count INTEGER NOT NULL DEFAULT 0,
  cancelled_count INTEGER NOT NULL DEFAULT 0,
  dismissed_at TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  finished_at TEXT                         -- 다 만들었거나(실패 포함) 멈췄다. 이때부터 고를 수 있다
);

-- 서버 뒤에서 도는 작업의 상태 (예: reply_gap_until — 다음 답글을 올려도 되는 시각)
CREATE TABLE IF NOT EXISTS work_state (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS post_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  content_revision INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('topic','expression')),
  kind TEXT NOT NULL,
  note TEXT,
  original_text TEXT NOT NULL,
  original_point TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE(post_id,content_revision,scope)
);
CREATE INDEX IF NOT EXISTS idx_post_feedback_post ON post_feedback(post_id,id);

CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER,
  post_id INTEGER,
  task TEXT NOT NULL,
  model TEXT NOT NULL,
  response_model TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_calls_batch ON ai_calls(batch_id,id);

CREATE TABLE IF NOT EXISTS candidate_batch_posts (
  batch_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  topic_id INTEGER NOT NULL,
  PRIMARY KEY(batch_id,post_id)
);
CREATE INDEX IF NOT EXISTS idx_candidate_batch_posts_post ON candidate_batch_posts(post_id);

-- '쓰지 말 것' 목록 — 승인 큐에서 사유를 적고 지운 글의 사유를 하나로 모은다. 같은 사유는 한 줄로 합치고 횟수만 올린다
-- (사유마다 쌓으면 같은 말 1,000개를 저장하고 불러온다). 페르소나 화면에서 고치거나 지울 수 있다.
CREATE TABLE IF NOT EXISTS deletion_rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  rule       TEXT NOT NULL,              -- 사람이 적은 사유 (합칠 때는 먼저 있던 문장을 둔다)
  count      INTEGER NOT NULL DEFAULT 1, -- 이 사유로 지운 글 수
  example    TEXT,                       -- 이 사유로 지운 글 하나의 앞부분 — 무엇이 문제였는지 보여 준다
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Retain receipts after post deletion; never recreate an old composition automatically.
CREATE TABLE IF NOT EXISTS compose_requests (
  request_key TEXT PRIMARY KEY,
  request_fingerprint TEXT NOT NULL,
  post_id INTEGER NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

-- 게시물에 첨부된 미디어 (캐러셀은 position 0..2)
CREATE TABLE IF NOT EXISTS post_media (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id        INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('image','video')),
  local_path     TEXT NOT NULL,           -- media/inbox 원본
  generated_path TEXT,                    -- 선택된 변형본. 없는 사진은 게시하지 않는다
  asset_id       INTEGER REFERENCES media_assets(id),
  variant_id     INTEGER REFERENCES media_variants(id),
  source_sha256  TEXT,
  media_sha256   TEXT,
  r2_key         TEXT,
  r2_url         TEXT,                    -- presigned URL (만료됨, 로그·디버깅용)
  alt_text       TEXT,
  position       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_post_media_post ON post_media(post_id);

-- A changed attachment must not erase the keys of uploads retained by an earlier attempt.
CREATE TABLE IF NOT EXISTS post_hosted_objects (
  object_key TEXT PRIMARY KEY,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hosted_objects_post ON post_hosted_objects(post_id);

-- 내 게시물에 달린 남의 답글
CREATE TABLE IF NOT EXISTS incoming_replies (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  threads_reply_id     TEXT NOT NULL UNIQUE,
  root_post_id         INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  parent_reply_id      TEXT,              -- replied_to.id — 대화 스레드 추적
  author_username      TEXT,              -- 비공개 계정이면 NULL
  text                 TEXT,
  permalink            TEXT,              -- 비공개 계정이면 NULL
  timestamp            TEXT,              -- API 상 작성 시각
  hide_status          TEXT,              -- NOT_HUSHED|UNHUSHED|HIDDEN|COVERED|BLOCKED|RESTRICTED
  is_reply_owned_by_me INTEGER NOT NULL DEFAULT 0,
  is_spam              INTEGER NOT NULL DEFAULT 0,   -- 표시용. 자동 숨김은 하지 않는다
  spam_score           REAL,
  spam_reason          TEXT,
  hidden_at            TEXT,              -- 수동 '숨기기' 실행 시각
  replied_post_id      INTEGER REFERENCES posts(id) ON DELETE SET NULL,  -- 우리가 단 답글
  status               TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','drafted','responded','ignored')),
  fetched_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  liked_at             TEXT,              -- 쓰지 않는다. 하트 기록 기능을 뺐다 (예전 값은 남겨 둔다)
  caution_reason       TEXT,              -- 만남·연락처·신상 질문·정체 의심. 하트도 답글도 하지 않고 표시만 한다
  caution_cleared_at   TEXT,              -- 사람이 주의를 해제한 시각. 주의 규칙이 다시 표시하지 않는다
  seen_scan            INTEGER,           -- 마지막으로 이 댓글을 본 수집 회차 (reply_sync_state.scan_id)
  gone_at              TEXT,              -- 끝까지 읽은 수집에서 보이지 않은 시각 — Threads 에서 지워졌다. 화면에서 뺀다
  declined_at          TEXT,              -- 답글 초안을 사람이 거절한 시각. 이 댓글에는 답하지 않는다 (status='ignored')
  decline_reason       TEXT,              -- 거절 사유. 있으면 다음 답글 초안에 '이런 답글은 피한다' 로 넘긴다
  skip_reason          TEXT,              -- 앱(AI 판단·댓글 수정)이 답하지 않기로 한 이유. 사람이 고른 응답 안 함에는 없다 (status='ignored')
  banhari_done_at      TEXT,              -- 예전 맞팔 인사 표시 (지금은 쓰지 않는다)
  media_type          TEXT,              -- API 의 media_type (TEXT_POST|IMAGE|VIDEO|CAROUSEL_ALBUM …)
  media_url            TEXT,              -- 사진이면 사진, 영상이면 썸네일 주소. Threads CDN 주소라 시간이 지나면 만료된다
  draft_requested_at   TEXT,              -- 답글 초안 대기열에 있다 (버튼은 요청만 남기고 서버가 뒤에서 만든다)
  draft_started_at     TEXT,              -- 지금 만드는 중
  draft_finished_at    TEXT,
  draft_outcome        TEXT,              -- made|skipped|flagged|failed — 마지막 요청의 결과
  draft_error          TEXT,              -- 만들지 못했거나 생략한 이유
  draft_batch          INTEGER            -- '모두 만들기' 한 번의 묶음 번호. 진행률을 센다
);
CREATE INDEX IF NOT EXISTS idx_incoming_status ON incoming_replies(status);
CREATE INDEX IF NOT EXISTS idx_incoming_root   ON incoming_replies(root_post_id);

CREATE TABLE IF NOT EXISTS reply_sync_state (
  post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL,
  credential_fingerprint TEXT NOT NULL,
  next_cursor TEXT,
  seen_cursors TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','complete','blocked')),
  pages_read INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_completed_at TEXT,
  error TEXT,
  scan_id INTEGER NOT NULL DEFAULT 0       -- 처음부터 다시 읽을 때마다 1씩 오른다. 0 은 회차 기록 전에 시작한 수집
);
CREATE INDEX IF NOT EXISTS idx_reply_sync_status ON reply_sync_state(status,last_checked_at);

-- [사용 안 함] 키워드 소통 기능의 흔적. 기능은 2026-09 에 제거했다 (앱 심사에 비즈니스 인증이
-- 필요해 개인 계정으로는 받을 수 없었다). 마이그레이션 1 이 이 표를 UPDATE 하므로 정의는 남긴다.
CREATE TABLE IF NOT EXISTS keyword_candidates (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword          TEXT NOT NULL,
  threads_media_id TEXT NOT NULL UNIQUE,
  author_username  TEXT,
  text             TEXT,
  permalink        TEXT,
  score            REAL,                  -- 소통 가치 0~1
  ai_comment       TEXT,                  -- 판단 근거
  draft_post_id    INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  status           TEXT NOT NULL DEFAULT 'found' CHECK (status IN ('found','drafted','responded','skipped')),
  found_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_kw_status ON keyword_candidates(status);

-- media/inbox 자산 대장
CREATE TABLE IF NOT EXISTS media_assets (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  filename     TEXT NOT NULL,
  path         TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL CHECK (kind IN ('image','video')),
  bytes        INTEGER,
  -- rejected: 리사이즈로 고칠 수 없는 사진(종횡비 초과 등). 배정 대상에서 제외한다.
  status       TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','reserved','used','missing','rejected')),
  note         TEXT,               -- rejected 이유 등 사람에게 보여 줄 메모
  used_by_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  -- gpt-image-2 변형 실패 횟수. 1장에 ~$0.26 이라 30분마다 도는 잡이 같은 사진을
  -- 무한 재시도를 막는다. 한도에 도달하면 변형과 사진 게시를 보류한다.
  variation_attempts INTEGER NOT NULL DEFAULT 0,
  -- 1 이면 페르소나 얼굴로 다시 만들 차례 (2026-11-17). 기존 변형본은 그대로 보이되 확인할 수 없다.
  persona_remake INTEGER NOT NULL DEFAULT 0,
  -- 게시 전 사진 검사 결과. passed 와 skipped 만 게시에 배정된다.
  -- pending: 아직 안 봤다 / blocked: 격리 / skipped: 검사 대상이 아니거나 검사가 꺼져 있다
  screen_state TEXT NOT NULL DEFAULT 'pending' CHECK (screen_state IN ('pending','passed','blocked','skipped')),
  screen_reason TEXT,             -- 격리 사유 (사람이 읽는 한 줄)
  screen_flags  TEXT,             -- 걸린 항목 키 JSON 배열 (brand, identity, ...)
  screened_at   TEXT,
  -- 인물 유무. 사용자가 넣는 폴더로 정해진다 (inbox=scene, inbox_person=person).
  -- NULL 은 미분류(폴더 구분 전에 등록됐거나 studio 에서 보낸 것) — 화면에서 직접 지정한다.
  subject      TEXT CHECK (subject IN ('person','scene')),
  -- 인물 없는 사진의 세부 카테고리 키 (lib/media/categories.ts). 사진 검사 때 AI 가 매긴다.
  category     TEXT,
  -- 찍은 곳 키 (REGIONS). NULL: 아직 안 매김 / 'unknown': 봤지만 사진에 근거가 없음
  region       TEXT,
  -- 인물 사진에 나오는 사람 수: one(1명) / multi(2명 이상). NULL 은 아직 안 매김 (2026-11-18)
  people       TEXT,
  -- 인물 사진의 글자: overlay(사람이 넣은 문구·낙서) / scene(원래 찍힌 간판·스티커 등, 명찰 제외) / no. NULL 은 아직 안 매김 (2026-11-18)
  has_text     TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  used_at      TEXT,
  source_sha256 TEXT,
  active_variant_id INTEGER REFERENCES media_variants(id),
  variation_token TEXT,
  variation_started_at TEXT,
  deleted_at TEXT,
  -- 보관한 사진: 글 밖에서 쓴 사진(프로필 사진 등). 값이 있으면 게시 배정·자동 변형·검사에서 뺀다.
  set_aside_at TEXT,
  -- 인물 사진을 사람이 게시해도 된다고 확인한 변형본. active_variant_id 와 같을 때만 게시에 쓴다.
  confirmed_variant_id INTEGER REFERENCES media_variants(id),
  -- AI 티 (2026-11-10): 검사가 변형본에서 AI 티를 찾으면 원본에서 한 번만 다시 만든다.
  -- retrying: 다시 만드는 중 / fixed: 다시 만들어 해결 / failed: 다시 만들어도 남아 격리
  ai_look_state TEXT,
  ai_look_reason TEXT,             -- 처음 찾은 AI 티 (검사가 본 것 한 문장)
  ai_look_retried_at TEXT,         -- 다시 만든 시각 — 한 번만 한다
  released_reason TEXT,            -- 격리 이력: 사람이 격리를 풀어 줄 때의 짧은 사유 (2026-11-23)
  priority_at TEXT,                -- 우선 사진: 사진 글을 쓸 때 먼저 쓴다. 누른 시각 순 (2026-11-25)
  import_key TEXT UNIQUE,
  import_fingerprint TEXT
);
CREATE INDEX IF NOT EXISTS idx_media_status ON media_assets(status);

CREATE TABLE IF NOT EXISTS media_variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES media_assets(id),
  source_sha256 TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  parent_variant_id INTEGER REFERENCES media_variants(id),
  guide TEXT
);

-- 이미지 생성(/studio) 잡. 고품질 8장이 8분 넘게 걸려 Server Action 안에서 끝낼 수 없다.
-- 요청은 잡 행만 만들고 즉시 돌아오며, 화면은 이 행을 폴링해 진행 상황을 본다.
CREATE TABLE IF NOT EXISTS studio_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  status        TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  source_path   TEXT NOT NULL,          -- 업로드된 원본 (media/studio/_source)
  source_name   TEXT NOT NULL,          -- 사용자가 올린 원래 파일명
  prompt        TEXT NOT NULL,
  model         TEXT NOT NULL,          -- Azure 배포명 (gpt-image-2 등)
  quality       TEXT NOT NULL DEFAULT 'high' CHECK (quality IN ('low','medium','high')),
  count         INTEGER NOT NULL DEFAULT 1,   -- 요청 장수 1~8
  out_dir       TEXT NOT NULL,          -- 저장 폴더 (media/studio 하위)
  error         TEXT,
  input_tokens  INTEGER,
  output_tokens INTEGER,                -- 이미지 출력 토큰 → 실비용 산출($30/1M)
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  started_at    TEXT,
  finished_at   TEXT,
  run_token TEXT,
  request_key TEXT UNIQUE,
  request_fingerprint TEXT,
  source_sha256 TEXT,
  retry_of INTEGER REFERENCES studio_jobs(id) ON DELETE SET NULL,
  delete_started_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_jobs_status ON studio_jobs(status);

CREATE TABLE IF NOT EXISTS studio_requests (
  request_key TEXT PRIMARY KEY,
  request_fingerprint TEXT,
  job_id INTEGER NOT NULL,
  deleted_at TEXT
);

-- 생성된 이미지 1장
CREATE TABLE IF NOT EXISTS studio_images (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES studio_jobs(id) ON DELETE CASCADE,
  path       TEXT NOT NULL UNIQUE,
  bytes      INTEGER,
  position   INTEGER NOT NULL DEFAULT 0,
  -- inbox 로 보낸 결과. 같은 이미지를 두 번 보내지 않도록 여기에 남긴다.
  sent_asset_id INTEGER REFERENCES media_assets(id) ON DELETE SET NULL,
  sha256     TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_studio_images_job ON studio_images(job_id);

-- 계정 단위 지표 시계열
CREATE TABLE IF NOT EXISTS metrics_snapshots (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  followers_count INTEGER,
  views           INTEGER,
  likes           INTEGER,
  replies         INTEGER,
  reposts         INTEGER,
  quotes          INTEGER,
  clicks          INTEGER
);
CREATE INDEX IF NOT EXISTS idx_metrics_taken ON metrics_snapshots(taken_at);

-- 게시물 단위 지표 시계열
CREATE TABLE IF NOT EXISTS post_metrics (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id  INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  taken_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  views    INTEGER,
  likes    INTEGER,
  replies  INTEGER,
  reposts  INTEGER,
  quotes   INTEGER,
  shares   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_post_metrics_post ON post_metrics(post_id, taken_at);

-- 활동 로그
CREATE TABLE IF NOT EXISTS activity_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  level       TEXT NOT NULL CHECK (level IN ('info','warn','error')),
  category    TEXT NOT NULL,
  message     TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_log_at ON activity_log(at);
