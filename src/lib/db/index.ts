import Database from 'better-sqlite3'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS } from '@/lib/default-settings'
import { addPostSafetyColumns } from '@/lib/db/post-safety-migration'
import { addPublicationPolicyColumns } from '@/lib/db/publication-policy-migration'
import { addMediaIdentity } from '@/lib/db/media-identity-migration'
import { addStudioWorkflow } from '@/lib/db/studio-workflow-migration'
import { addRequestReceipts } from '@/lib/db/request-receipts-migration'
import { addReviewSafety } from '@/lib/db/review-safety-migration'
import { mergeDeletionRule } from '@/lib/deletion-rule-merge'
import { addHostedObjects } from '@/lib/db/hosted-objects-migration'
import { addReplySync } from '@/lib/db/reply-sync-migration'
import { addCandidateWorkflow } from '@/lib/db/candidate-workflow-migration'
import { addPostFeedback } from '@/lib/db/post-feedback-migration'
import { addAiCalls } from '@/lib/db/ai-calls-migration'
import { addHistoryManagement } from '@/lib/db/history-management-migration'
import { addTopicReadiness } from '@/lib/db/topic-readiness-migration'

const DB_PATH = path.join(process.cwd(), 'data', 'app.db')
const SCHEMA_PATH = path.join(process.cwd(), 'src', 'lib', 'db', 'schema.sql')

/**
 * 컬럼이 없을 때만 추가한다.
 *
 * `schema.sql` 에 새 컬럼을 넣으면 **새 DB 에는 이미 있고 기존 DB 에는 없다.**
 * 그런데 `ALTER TABLE ADD COLUMN` 은 이미 있으면 에러라, 조건 없이 쓰면 새 DB 에서
 * 마이그레이션이 깨진다. (`ADD COLUMN IF NOT EXISTS` 는 SQLite 에 없다.)
 */
function addColumnIfMissing(db: Database.Database, table: string, column: string, decl: string) {
  const cols = db.pragma(`table_info(${table})`) as { name: string }[]
  if (cols.some((c) => c.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
}

/** 마이그레이션 한 단계 — SQL 문 목록이거나, 조건이 필요하면 함수. */
type Migration = string[] | ((db: Database.Database) => void)

/**
 * schema.sql 이후에 생긴 변경을 순서대로 적용한다.
 * user_version 을 카운터로 써서 이미 적용된 것은 건너뛴다.
 * 규칙: 한 번 추가한 항목은 절대 수정/삭제하지 않고 뒤에만 붙인다.
 */
const migrations: Migration[] = [
  // 1) 시각 저장 형식을 ISO+Z 로 통일한다.
  //    예전 기본값이던 datetime('now') 는 'YYYY-MM-DD HH:MM:SS' (타임존 표시 없음) 을 남겨서
  //    JS 가 로컬(KST)로 해석해 9시간 과거로 표시되고, ISO 형식과 섞이면 정렬도 뒤집힌다.
  //    ('T' > ' ' 이므로 문자열 비교가 어긋난다.) DEFAULT 는 schema.sql 에서 이미 고쳤고
  //    여기서는 남아 있는 값만 바꾼다.
  [
    `UPDATE personas          SET updated_at = replace(updated_at,' ','T')||'Z' WHERE updated_at LIKE '% %'`,
    `UPDATE posts             SET created_at = replace(created_at,' ','T')||'Z' WHERE created_at LIKE '% %'`,
    `UPDATE posts             SET updated_at = replace(updated_at,' ','T')||'Z' WHERE updated_at LIKE '% %'`,
    `UPDATE posts             SET scheduled_at = replace(scheduled_at,' ','T')||'Z' WHERE scheduled_at LIKE '% %'`,
    `UPDATE posts             SET published_at = replace(published_at,' ','T')||'Z' WHERE published_at LIKE '% %'`,
    `UPDATE incoming_replies  SET fetched_at = replace(fetched_at,' ','T')||'Z' WHERE fetched_at LIKE '% %'`,
    `UPDATE incoming_replies  SET hidden_at  = replace(hidden_at,' ','T')||'Z'  WHERE hidden_at LIKE '% %'`,
    `UPDATE keyword_candidates SET found_at  = replace(found_at,' ','T')||'Z'   WHERE found_at LIKE '% %'`,
    `UPDATE media_assets      SET created_at = replace(created_at,' ','T')||'Z' WHERE created_at LIKE '% %'`,
    `UPDATE media_assets      SET used_at    = replace(used_at,' ','T')||'Z'    WHERE used_at LIKE '% %'`,
    `UPDATE metrics_snapshots SET taken_at   = replace(taken_at,' ','T')||'Z'   WHERE taken_at LIKE '% %'`,
    `UPDATE post_metrics      SET taken_at   = replace(taken_at,' ','T')||'Z'   WHERE taken_at LIKE '% %'`,
    `UPDATE activity_log      SET at         = replace(at,' ','T')||'Z'         WHERE at LIKE '% %'`,
  ],

  // 2) media_assets 에 'rejected' 상태와 note 컬럼을 추가한다.
  //    종횡비 10:1 초과처럼 리사이즈로 고칠 수 없는 사진이 'inbox' 로 남으면 게시 슬롯에
  //    배정된 뒤 검증에서 실패해 재시도 예산만 태운다. 아예 배정 대상에서 빼고 사람에게
  //    이유를 보여 줘야 한다. status 는 CHECK 제약이라 값을 늘리려면 테이블을 다시 만든다.
  //    (media_assets 를 참조하는 테이블은 없으므로 재작성이 안전하다.)
  [
    `CREATE TABLE media_assets_new (
       id           INTEGER PRIMARY KEY AUTOINCREMENT,
       filename     TEXT NOT NULL,
       path         TEXT NOT NULL UNIQUE,
       kind         TEXT NOT NULL CHECK (kind IN ('image','video')),
       bytes        INTEGER,
       status       TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','reserved','used','missing','rejected')),
       note         TEXT,
       used_by_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
       created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
       used_at      TEXT
     )`,
    `INSERT INTO media_assets_new (id, filename, path, kind, bytes, status, used_by_post_id, created_at, used_at)
       SELECT id, filename, path, kind, bytes, status, used_by_post_id, created_at, used_at FROM media_assets`,
    `DROP TABLE media_assets`,
    `ALTER TABLE media_assets_new RENAME TO media_assets`,
    `CREATE INDEX IF NOT EXISTS idx_media_status ON media_assets(status)`,
  ],

  // 3) posts 에 angle(글의 결) / generated_by 를 추가한다.
  //    어느 결의 글이 반응을 얻었는지 Phase 7 분석에서 보려면 생성 시점에 남겨야 한다.
  //    (게시 후에는 본문만 보고 되짚을 수 없다.) generated_by 는 AI 글과 사람 글, 그리고
  //    키 없이 만들어진 목업 글을 구분해 — 목업이 실수로 게시되지 않게 UI 에서 경고한다.
  //    schema.sql 에도 넣었으므로 새 DB 에는 이미 있다 → 조건부로 추가한다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'angle', 'TEXT')
    addColumnIfMissing(db, 'posts', 'generated_by', 'TEXT')
  },

  // 4) media_assets 에 variation_attempts 를 추가한다.
  //    변형 잡은 30분마다 돌고 1장에 ~$0.26 이다. 실패(콘텐츠 필터·API 오류)를 세지 않으면
  //    같은 사진을 영원히 다시 시도해 하루 $12 이상이 조용히 새어 나간다.
  //    한도를 넘긴 사진은 변형 없이 원본으로 게시한다 (사진을 버리지는 않는다).
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'variation_attempts', 'INTEGER NOT NULL DEFAULT 0')
  },

  // 5) posts 에 voice(말투)를 추가한다.
  //    angle 이 "무엇을 쓰나" 라면 voice 는 "어떻게 말하나" 다. 같은 질문글이어도
  //    친구에게 말하듯 쓴 글과 혼잣말체 글의 반응이 다를 수 있어, 분석에서 비교하려면
  //    angle 과 마찬가지로 생성 시점에 남겨야 한다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'voice', 'TEXT')
  },

  // 6) posts 에 point(이 글의 한 줄)를 추가한다.
  //    모델이 본문을 쓰기 전에 "이 글을 한 줄로 말하면 뭔데" 를 먼저 적게 하고, 그 답을
  //    저장한다. 두 가지를 얻는다: (a) 요약이 안 나오는 글은 모델이 스스로 못 쓰게 되고,
  //    (b) 사람이 승인 전에 "그래서 무슨 말을 하려는 글인지" 를 한 줄로 확인할 수 있다.
  //    장면만 나열하다 끝나는 글이 큐에 올라온 것이 이 컬럼을 만든 이유다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'point', 'TEXT')
  },

  // 7) 이미지 생성 화면(/studio)의 잡·결과 테이블.
  //    고품질 8장이 8분을 넘겨(실측: high n=2 가 125초) Server Action 안에서 끝낼 수 없다.
  //    그래서 요청은 잡 행만 만들고 바로 돌아오고, 화면이 이 행을 폴링한다.
  //    schema.sql 에도 넣었으므로 새 DB 에는 이미 있다 → IF NOT EXISTS 로 둔다.
  [
    `CREATE TABLE IF NOT EXISTS studio_jobs (
       id            INTEGER PRIMARY KEY AUTOINCREMENT,
       status        TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
       source_path   TEXT NOT NULL,
       source_name   TEXT NOT NULL,
       prompt        TEXT NOT NULL,
       model         TEXT NOT NULL,
       quality       TEXT NOT NULL DEFAULT 'high' CHECK (quality IN ('low','medium','high')),
       count         INTEGER NOT NULL DEFAULT 1,
       out_dir       TEXT NOT NULL,
       error         TEXT,
       input_tokens  INTEGER,
       output_tokens INTEGER,
       created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
       started_at    TEXT,
       finished_at   TEXT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_studio_jobs_status ON studio_jobs(status)`,
    `CREATE TABLE IF NOT EXISTS studio_images (
       id         INTEGER PRIMARY KEY AUTOINCREMENT,
       job_id     INTEGER NOT NULL REFERENCES studio_jobs(id) ON DELETE CASCADE,
       path       TEXT NOT NULL UNIQUE,
       bytes      INTEGER,
       position   INTEGER NOT NULL DEFAULT 0,
       sent_asset_id INTEGER REFERENCES media_assets(id) ON DELETE SET NULL,
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
     )`,
    `CREATE INDEX IF NOT EXISTS idx_studio_images_job ON studio_images(job_id)`,
  ],

  // 8) media_assets 에 게시 전 사진 검사 결과를 추가한다.
  //    스펙 검사(종횡비·용량)만으로는 "올려도 되는 사진인가" 를 못 가른다.
  //    그래서 배정 전에 한 단계를 두고, 통과한 것만 게시 풀에 넣는다 (2026-12-13 부터 검사는 끄고 'skipped' 로 받는다).
  //    기존 자산은 전부 'pending' 으로 시작해 검사를 한 번 받는다.
  (db) => {
    addColumnIfMissing(
      db,
      'media_assets',
      'screen_state',
      `TEXT NOT NULL DEFAULT 'pending' CHECK (screen_state IN ('pending','passed','blocked','skipped'))`,
    )
    addColumnIfMissing(db, 'media_assets', 'screen_reason', 'TEXT')
    addColumnIfMissing(db, 'media_assets', 'screen_flags', 'TEXT')
    addColumnIfMissing(db, 'media_assets', 'screened_at', 'TEXT')
  },

  // 9) media_assets 에 subject(인물 유무)와 category(세부 카테고리)를 추가한다.
  //    글에 따라 인물 사진(셀카 등)을 붙일지 사물·풍경 사진을 붙일지 갈라 쓰려면
  //    자산 단위로 분류가 남아 있어야 한다. subject 는 사용자가 넣는 폴더
  //    (inbox / inbox_person)로 정해지고, category 는 사진 검사 때 AI 가 매긴다.
  //    기존 자산은 전부 NULL(미분류)로 시작해 화면에서 직접 지정한다.
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'subject', `TEXT CHECK (subject IN ('person','scene'))`)
    addColumnIfMissing(db, 'media_assets', 'category', 'TEXT')
  },

  // 10) AI 가 추측한 subject 를 되돌린다.
  //     9) 직후에는 분류 백필이 비전으로 has_person 을 물어 subject 를 채웠는데, 강아지·
  //     풍경 사진이 인물로 분류돼 '인물' 탭에 섞였다. 인물 유무는 사용자가 파일을 넣는
  //     폴더로만 정하기로 했으므로(inbox=scene, inbox_person=person) 추측값을 지운다.
  //     이 시점의 media/inbox_person 은 한 번도 쓰인 적이 없어 'person' 은 전부 추측이다 —
  //     사람이 카드에서 직접 지정한 값도 함께 초기화된다.
  (db) => {
    db.prepare(`UPDATE media_assets SET subject='scene' WHERE subject='person'`).run()
  },

  // 11) posts 에 reject_reason 을 추가한다.
  //     거절은 상태만 바뀌고 이유가 어디에도 남지 않았다. 그래서 같은 실수(퇴사한 인물이
  //     회식·탕비실 이야기를 쓰는 것)가 다음 생성에서 그대로 반복됐다. 사유를 남겨 다음
  //     프롬프트에 "이런 글은 쓰지 마라" 로 넣는다.
  //     이미 거절된 회사 이야기 글에는 사유를 채워 둔다 — 사용자가 "현재 직장을 다니지 않는
  //     상황" 이라고 알려 준 그 내용이고, 비워 두면 모델이 무엇이 문제였는지 알 수 없다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'reject_reason', 'TEXT')
    db.prepare(
      `UPDATE posts SET reject_reason = '퇴사해서 지금은 직장이 없는 사람이다. 출근·퇴근·회사·회식·탕비실·팀 동료 이야기는 이 사람의 하루에 없다.'
        WHERE status='rejected' AND reject_reason IS NULL
          AND (text LIKE '%회식%' OR text LIKE '%탕비실%' OR text LIKE '%출근%' OR text LIKE '%퇴근%'
               OR text LIKE '%회사%' OR text LIKE '%사무실%' OR text LIKE '%옆팀%')`,
    ).run()
  },
  // 12) 생성 작업 소유권과 게시 결과 불명 상태. 기존 글의 내용·승인 상태는 유지한다.
  addPostSafetyColumns,
  // 13) 기존 승인 시각을 추정하지 않고, 다음 명시적 확인부터 기록한다.
  addPublicationPolicyColumns,
  // 14) 자산과 불변 변형본 식별. 예전 파일명만으로 변형본을 추정하지 않는다.
  addMediaIdentity,
  // 15) 업로드·생성 요청 중복 방지와 Studio 실행 소유권. 기존 작업은 재실행하지 않는다.
  addStudioWorkflow,
  // 16) 삭제해도 요청 이력은 보존하며, 업로드 원문과 변경 가능한 자산 해시를 분리한다.
  addRequestReceipts,
  // 17) 수동 작성 영수증과 실제 게시 전송 시각. 기존 기록은 추정하지 않는다.
  addReviewSafety,
  // 18) 재시도 중 교체된 R2 업로드 키도 유지한다. 기존 객체를 삭제하지 않는다.
  addHostedObjects,
  // 19) 댓글 수집 체크포인트. 기존 댓글의 완료 여부를 추정하지 않는다.
  addReplySync,
  // 20) 추가 변형의 계보와 수정 요청. 기존 변형본은 원본에서 바로 만든 것(부모 없음)으로 둔다.
  (db) => {
    addColumnIfMissing(db, 'media_variants', 'parent_variant_id', 'INTEGER REFERENCES media_variants(id)')
    addColumnIfMissing(db, 'media_variants', 'guide', 'TEXT')
  },
  // 21) 게시에 쓴 사진은 삭제 대상이 아니라 게시물 → 사용한 이미지에서 본다. 삭제함에 있던 것은 꺼낸다.
  (db) => {
    db.prepare("UPDATE media_assets SET deleted_at=NULL WHERE deleted_at IS NOT NULL AND status='used'").run()
  },
  // 22) 글 밖에서 쓴 사진의 보관. 상태(status)는 그대로 두고 표시만 한다 — 되돌리면 원래 자리로 간다.
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'set_aside_at', 'TEXT')
  },
  // 23) 댓글 관리 — 하트를 눌렀다는 사람의 기록, 응답하지 않을 댓글(만남·연락처·신상)의 사유.
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'liked_at', 'TEXT')
    addColumnIfMissing(db, 'incoming_replies', 'caution_reason', 'TEXT')
  },
  // 24) 사람이 주의를 해제한 시각 — 주의 규칙이 다시 표시하지 않게 한다.
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'caution_cleared_at', 'TEXT')
  },
  // 25) Threads 에서 지워진 댓글 — 처음부터 끝까지 읽은 수집에서 안 보이면 표시한다. 다시 보이면 되살린다.
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'seen_scan', 'INTEGER')
    addColumnIfMissing(db, 'incoming_replies', 'gone_at', 'TEXT')
    addColumnIfMissing(db, 'reply_sync_state', 'scan_id', 'INTEGER NOT NULL DEFAULT 0')
  },
  // 26) 응답 거절 — 사람이 답글 초안을 거절한 댓글. 다시 생성 대기로 잡지 않고, 사유는 다음 답글 초안에 넘긴다.
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'declined_at', 'TEXT')
    addColumnIfMissing(db, 'incoming_replies', 'decline_reason', 'TEXT')
  },
  // 27) 댓글에 단 사진 — 화면에 보여 주고 답글 초안이 함께 본다. 사진만 있는 댓글은 본문 없음이 아니다.
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'media_type', 'TEXT')
    addColumnIfMissing(db, 'incoming_replies', 'media_url', 'TEXT')
  },
  // 28) 화면과 떼어 낸 느린 작업 — 게시 요청과 답글 초안 요청. 버튼은 요청만 남기고 서버가 뒤에서 차례로 처리한다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'publish_requested_at', 'TEXT')
    addColumnIfMissing(db, 'posts', 'publish_request_revision', 'INTEGER')
    addColumnIfMissing(db, 'posts', 'publish_error', 'TEXT')
    addColumnIfMissing(db, 'posts', 'publish_started_at', 'TEXT')
    for (const col of ['draft_requested_at', 'draft_started_at', 'draft_finished_at', 'draft_outcome', 'draft_error']) {
      addColumnIfMissing(db, 'incoming_replies', col, 'TEXT')
    }
    addColumnIfMissing(db, 'incoming_replies', 'draft_batch', 'INTEGER')
  },
  // 29) 승인 큐의 '삭제' — 글은 바로 지우고, 사유를 적었을 때만 사유를 남겨 다음 생성에 쓴다. (30 에서 deletion_rules 로 바뀐다)
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS deletion_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_type  TEXT NOT NULL,              -- post | self_thread
  text       TEXT NOT NULL,              -- 지운 글 본문 (사유와 함께 보여 줘야 무엇이 문제였는지 안다)
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);`)
  },
  // 30) 삭제 사유를 글마다 쌓지 않고 '쓰지 말 것' 목록 하나로 모은다. 예전 거절 사유와 29 의 메모도 합쳐 옮긴다.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS deletion_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1, example TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`)
    const old = [
      ...(db.prepare(`SELECT reject_reason AS reason, text FROM posts WHERE type<>'reply' AND status='rejected'
        AND trim(COALESCE(reject_reason,''))<>'' ORDER BY updated_at`).all() as { reason: string; text: string }[]),
      ...(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='deletion_notes'").get()
        ? db.prepare('SELECT reason, text FROM deletion_notes ORDER BY id').all() as { reason: string; text: string }[] : []),
    ]
    for (const o of old) mergeDeletionRule(db, o.reason, o.text)
    db.exec('DROP TABLE IF EXISTS deletion_notes')
  },
  // 31) 게시 대기열 상태 — 다음 답글을 올려도 되는 시각. 서버가 꺼졌다 켜져도 간격을 지킨다.
  (db) => {
    db.exec('CREATE TABLE IF NOT EXISTS work_state (key TEXT PRIMARY KEY, value TEXT)')
  },
  // 32) 글 후보 여러 개 — 한 번에 1~10개 만들고 그중 하나를 고른다. 고르지 않은 것은 지운다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'candidate_batch', 'INTEGER')
    db.exec(`CREATE TABLE IF NOT EXISTS candidate_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, requested INTEGER NOT NULL, made INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), finished_at TEXT)`)
  },
  // 33) 주제별 스타일 — 한 주제에 스타일이 다른 글 5개를 만들고 하나를 올린다. 스타일은 사전으로 쌓고, 고른 것을 기록해 선호를 본다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'topic_group', 'INTEGER')
    addColumnIfMissing(db, 'posts', 'style_id', 'INTEGER')
    db.exec(`CREATE TABLE IF NOT EXISTS writing_styles (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'seed', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));
    CREATE TABLE IF NOT EXISTS style_choices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER, topic_group INTEGER, style_id INTEGER REFERENCES writing_styles(id),
      outcome TEXT NOT NULL, angle TEXT, media_type TEXT, topic_tag TEXT, point TEXT,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));`)
    db.exec(`INSERT OR IGNORE INTO writing_styles(name, description) VALUES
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
      ('긴 생각 정리', '문단 2~3개로 생각을 조금 길게 풀어 쓴다 (300자 안). 이모지 없음.')`)
  },
  // 34) 지운 주제 — 지운 글은 DB 에서 사라져 다음 생성이 같은 소재를 또 꺼냈다. 한 줄 요약만 남겨 반복을 막는다.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS discarded_topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT, point TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`)
  },
  // 35) 후보 생성 단계와 미시작 주제 취소를 저장한다.
  addCandidateWorkflow,
  // 36) 소재 선호와 표현 피드백을 별도로 보관한다. 원글을 삭제해도 의견은 남긴다.
  addPostFeedback,
  // 37) 응답 검증 실패를 포함한 AI 호출 사용량과 묶음 연결.
  addAiCalls,
  // 38) 정리 후에도 생성 이력 연결을 보존하고 피드백 편집 충돌을 구분한다.
  addHistoryManagement,
  // 39) 전체 묶음과 별도로 주제의 모든 스타일 저장 완료를 표시한다.
  addTopicReadiness,
  // 40) Threads 에서 지워진 원글. 댓글 조회가 영영 실패하므로 수집·지표 대상에서 뺀다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'threads_removed_at', 'TEXT')
  },
  // 41) 인물 사진은 사람이 확인한 변형본만 게시한다 (2026-11-02). 기존 사진은 미확인으로 시작한다.
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'confirmed_variant_id', 'INTEGER REFERENCES media_variants(id)')
  },
  // 42) 앱이 스스로 답하지 않기로 한 댓글의 이유 (2026-11-07). 사람이 고른 '응답 안 함' 과 칸을 나눈다.
  //     지금까지 AI 가 생략한 것은 초안 요청 결과(skipped)에 이유가 남아 있어 그것으로 채운다.
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'skip_reason', 'TEXT')
    db.prepare(`UPDATE incoming_replies SET skip_reason=COALESCE(NULLIF(trim(draft_error),''),'추가 응답이 필요하지 않은 대화입니다.')
      WHERE status='ignored' AND draft_outcome='skipped' AND declined_at IS NULL AND caution_reason IS NULL`).run()
  },
  // 43) 쿠팡파트너스 상품글 (2026-11-07). 본글에 kind='coupang' 을 달고, 고른 상품과 링크는 coupang_posts 에 둔다.
  (db) => {
    addColumnIfMissing(db, 'posts', 'kind', 'TEXT')
    db.exec(`CREATE TABLE IF NOT EXISTS coupang_posts (
      post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      keyword TEXT, angle TEXT, product_id INTEGER, item_id INTEGER, vendor_item_id INTEGER,
      title TEXT, image TEXT, sales_price INTEGER, rating_average REAL, rating_count INTEGER,
      url TEXT, reason TEXT, link_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`)
    db.exec('CREATE INDEX IF NOT EXISTS idx_coupang_posts_product ON coupang_posts(product_id)')
  },
  // 44) 댓글 자동화를 게시글 자동화와 따로 켠다 (2026-11-08). 지금까지는 스케줄러 하나가 둘 다 돌렸으니 같은 값으로 시작한다.
  (db) => {
    db.prepare(`INSERT OR IGNORE INTO settings(key, value)
      SELECT 'reply_scheduler_enabled', value FROM settings WHERE key='scheduler_enabled'`).run()
  },
  // 45) 자동으로 대기열에 넣은 게시(자동 답글)를 표시한다 — 게시 가능 시간 밖에서는 멈췄다가 아침에 이어서 올린다.
  //     사람이 누른 게시는 예전처럼 시간 제한 없이 올린다 (2026-11-09 검토)
  (db) => {
    addColumnIfMissing(db, 'posts', 'publish_request_auto', 'INTEGER NOT NULL DEFAULT 0')
  },
  // 46) 글의 소재 표시 (2026-11-09). 지금은 쓰지 않는다
  (db) => {
    addColumnIfMissing(db, 'posts', 'theme', 'TEXT')
  },
  // 47) 사진 검사에 'AI 티' 항목을 더하고 올라갈 변형본까지 본다 (2026-11-09). 통과했던 대기 사진은 다시 검사한다.
  (db) => {
    db.prepare(`UPDATE media_assets SET screen_state='pending'
      WHERE screen_state='passed' AND status='inbox' AND deleted_at IS NULL AND used_by_post_id IS NULL`).run()
  },
  // 48) 쿠팡파트너스 실적 (2026-11-09). 날짜별 클릭·주문·수익과 상품별 실적을 받아 둔다.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS coupang_daily_report (day TEXT PRIMARY KEY, clicks INTEGER NOT NULL DEFAULT 0,
      orders INTEGER NOT NULL DEFAULT 0, gmv INTEGER NOT NULL DEFAULT 0, commission INTEGER NOT NULL DEFAULT 0, fetched_at TEXT NOT NULL)`)
    db.exec(`CREATE TABLE IF NOT EXISTS coupang_product_report (product_id INTEGER NOT NULL, title TEXT, clicks INTEGER,
      orders INTEGER NOT NULL DEFAULT 0, gmv INTEGER NOT NULL DEFAULT 0, commission INTEGER NOT NULL DEFAULT 0,
      period_start TEXT, period_end TEXT, fetched_at TEXT NOT NULL)`)
  },
  // 49) AI 티 — 바로 격리하지 않고 원본에서 한 번 다시 만들고, 사진에 표시한다 (2026-11-10 사용자).
  //     47) 에서 AI 티로 격리된 사진은 다시 검사 대기로 돌려 새 흐름(한 번 다시 만들기)을 타게 한다.
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'ai_look_state', 'TEXT')
    addColumnIfMissing(db, 'media_assets', 'ai_look_reason', 'TEXT')
    addColumnIfMissing(db, 'media_assets', 'ai_look_retried_at', 'TEXT')
    db.prepare(`UPDATE media_assets SET screen_state='pending', screen_reason=NULL
      WHERE screen_state='blocked' AND screen_flags LIKE '%ai_look%' AND screen_flags NOT LIKE '%uniform%' AND screen_flags NOT LIKE '%"name"%'
        AND status='inbox' AND deleted_at IS NULL`).run()
  },
  // 50) 맞팔 인사 댓글을 단 사람에게 돌려줬다는 표시 (2026-11-12). 지금은 쓰지 않는다
  (db) => {
    addColumnIfMissing(db, 'incoming_replies', 'banhari_done_at', 'TEXT')
  },
  // 51) 인물 없는 사진의 카테고리를 2단으로 나누고, 찍은 곳(region)을 따로 매긴다 (2026-11-14 사용자).
  //     나누기 전 키(food·animal…)는 그대로 두고 상위 칸에 보인다 — 다시 분류하면 하위 키로 바뀐다.
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'region', 'TEXT')
  },
  // 52) 인물 카테고리 키 이름 바꾸기 (2026-11-15). 인물 사진은 2026-12-13 부터 쓰지 않는다
  (db) => {
    db.prepare(`UPDATE media_assets SET category='casual_selfie' WHERE subject='person' AND category='selfie'`).run()
  },
  // 53) 쿠팡글 첫 줄 훅 (2026-11-16 사용자). 훅별 조회·댓글·클릭을 비교하려고 남긴다. 예전 글은 NULL.
  (db) => {
    addColumnIfMissing(db, 'coupang_posts', 'hook', 'TEXT')
  },
  // 54) 쿠팡글을 글 비율(N개 중 1개)에서 날짜 기준(N일에 M개)으로 바꾼다 (2026-11-17 사용자). 꺼 두었으면 꺼진 채로 두고,
  //     켜져 있었으면 기본값(1일에 1개)으로 시작한다 — 하루 3~4개에 4개 중 1개면 하루 1개 남짓이었다.
  (db) => {
    db.prepare(`INSERT OR IGNORE INTO settings(key, value)
      SELECT 'coupang_every_days', '0' FROM settings WHERE key='coupang_one_in' AND value='0'`).run()
  },
  // 55) 페르소나 얼굴로 다시 만들 인물 사진 (2026-11-17). 기존 변형본은 지우지도 숨기지도 않고 그대로 두고,
  //     자동 변형이 이 표시가 붙은 사진을 얼굴 변환으로 새로 만든다. 새 결과가 나오면 표시가 풀린다.
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'persona_remake', 'INTEGER NOT NULL DEFAULT 0')
  },
  // 56) 인물 사진에 나오는 사람 수 — 1명 / 2명 이상 (2026-11-18 사용자). 검사와 분류가 같이 매긴다
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'people', 'TEXT')
  },
  // 57) 인물 사진의 글자 — 사람이 넣은 글자 / 사진 속 글자 / 없음 (2026-11-18 사용자). 검사와 분류가 같이 매긴다
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'has_text', 'TEXT')
  },
  // 58) 되물음으로 끝낸 답글 표시 (2026-11-19 사용자). 상대가 그 질문에 답하면 한 번만 더 답한다 (reply-level 'answer')
  (db) => {
    addColumnIfMissing(db, 'posts', 'asks_back', 'INTEGER NOT NULL DEFAULT 0')
  },
  // 59) 격리 이력 — 사람이 격리를 풀어 준 사진에 왜 격리됐었는지 짧게 남긴다 (2026-11-23 사용자).
  //     예전에 풀어 준 사진은 원래 사유가 지워졌으니, 남아 있는 AI 티 사유로 채운다
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'released_reason', 'TEXT')
    db.prepare(`UPDATE media_assets SET released_reason='AI 티: ' || ai_look_reason
      WHERE released_reason IS NULL AND screen_reason LIKE '사람이 직접 통과%' AND ai_look_reason IS NOT NULL`).run()
  },
  // 60) 우선 사진 — 사진 글을 쓸 때 사람이 고른 사진부터 쓴다 (2026-11-25 사용자). 누른 시각 순으로 쓴다
  (db) => {
    addColumnIfMissing(db, 'media_assets', 'priority_at', 'TEXT')
  },
  // 61) 일반글 자리의 표시 — 사진·질문 (2026-11-28 사용자: 비율 대신 'N일에 M개'). JSON 배열, 예전 자리는 NULL.
  //     예전 비율 설정은 더 쓰지 않는다 — 'N일에 M개' 기본값이 대신한다
  (db) => {
    addColumnIfMissing(db, 'posts', 'slot_plan', 'TEXT')
    db.prepare("DELETE FROM settings WHERE key IN ('media_post_ratio','question_post_ratio','crew_post_ratio')").run()
  },
  // 62) 쿠팡파트너스 Open API (2026-12-03) — 링크마다 꼬리표(subId)를 붙여 글별 실적을 받는다.
  //     날짜별 합계에는 네이버 블로그·프로필 링크 실적도 섞여서, 꼬리표별로 따로 둔다
  (db) => {
    addColumnIfMissing(db, 'coupang_posts', 'sub_id', 'TEXT')
    db.exec(`CREATE TABLE IF NOT EXISTS coupang_subid_report (day TEXT NOT NULL, sub_id TEXT NOT NULL, clicks INTEGER NOT NULL DEFAULT 0,
      orders INTEGER NOT NULL DEFAULT 0, gmv INTEGER NOT NULL DEFAULT 0, commission INTEGER NOT NULL DEFAULT 0, fetched_at TEXT NOT NULL,
      PRIMARY KEY (day, sub_id))`)
  },
  // 63) 쿠팡글 링크 이어쓰기에 같이 다는 '오늘 특가 모음'(골드박스) 링크 (2026-12-03). 같은 글 꼬리표로 만든다
  (db) => {
    addColumnIfMissing(db, 'coupang_posts', 'extra_url', 'TEXT')
  },
  // 64) 잘 읽히는 일반글 밑에 다는 관련 쿠팡 링크 (2026-12-03). 한 글은 한 번만 본다 — 달지 않은 글도 행을 남긴다 (url NULL)
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS coupang_related (post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      sub_id TEXT NOT NULL, keyword TEXT, product_id INTEGER, title TEXT, url TEXT, line TEXT, reason TEXT,
      link_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL, created_at TEXT NOT NULL)`)
  },
  // 65) 쿠팡글 링크 댓글에 상품명·가격대·아쉬운 점 한 줄 (link_note), 상품 3개를 묶은 리스트형 글 (format='list', items_json)
  //     (2026-12-14 사용자: 반응이 잘 나오는 포맷 — 리스트·정착템형, 첫 답글에 제품명·가격대·단점 1줄)
  (db) => {
    addColumnIfMissing(db, 'coupang_posts', 'format', 'TEXT')
    addColumnIfMissing(db, 'coupang_posts', 'link_note', 'TEXT')
    addColumnIfMissing(db, 'coupang_posts', 'items_json', 'TEXT')
  },
]

function applySchema(db: Database.Database) {
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'))

  const current = db.pragma('user_version', { simple: true }) as number
  for (let i = current; i < migrations.length; i++) {
    const step = migrations[i]
    const tx = db.transaction(() => {
      if (typeof step === 'function') step(db)
      else for (const stmt of step) db.exec(stmt)
      db.pragma(`user_version = ${i + 1}`)
    })
    tx()
  }

  // 기본 설정 시딩 — 이미 있는 키는 건드리지 않는다
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
  const seed = db.transaction(() => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      insert.run(key, JSON.stringify(value))
    }
  })
  seed()

  // 페르소나가 하나도 없으면 기본 페르소나를 만든다
  const personaCount = db.prepare('SELECT COUNT(*) AS c FROM personas').get() as { c: number }
  if (personaCount.c === 0) {
    db.prepare(
      `INSERT INTO personas (name, age, job, tone, interests, bio, system_prompt_extra)
       VALUES (@name, @age, @job, @tone, @interests, @bio, @extra)`,
    ).run({
      name: '지우',
      age: 32,
      job: '사무직 직장인',
      // 종결어미 지시는 여기 쓰지 않는다 — voice.ts 가 담당한다. 여기엔 "성격" 만 적는다.
      // ("반말체" 라고만 쓰면 모델이 일기 문체("~한다")로 해석한다. 실제로 그렇게 나왔다.)
      // "담담한" 이라고 썼더니 감정 없이 장면만 나열하는 글이 나왔다 → 사람 성격으로 바꿨다.
      tone:
        '솔직하고 말이 좀 많은 사람. 사소한 걸 재밌어하고 자기가 한 실수를 웃으면서 얘기한다. ' +
        '과장하지 않고 홍보 말투를 쓰지 않는다. 분위기 잡거나 여운을 남기려 하지 않는다.',
      interests: '홈트, 러닝, 식단 관리, 체중 기록, 아침 루틴, 카페, 주말 산책',
      bio:
        '평일엔 앉아서 일하고 퇴근 후에 홈트와 러닝으로 버티는 32세 직장인. ' +
        '작년에 8kg 빼고 유지 중이라 다이어트의 현실적인 어려움을 잘 안다. ' +
        '요란한 성공담보다 오늘 하루 지킨 작은 습관을 기록하는 쪽을 좋아한다.',
      extra:
        '- 전문가처럼 단정하지 말고 내 경험으로만 말한다.\n' +
        '- 의학적 효능이나 수치 보장을 주장하지 않는다.\n' +
        '- 특정 제품이나 브랜드를 먼저 언급하지 않는다.',
    })
  }
}

declare global {
  // dev HMR 에서 커넥션이 계속 새로 열리는 것을 막는다
  var __threadsAutoDb: Database.Database | undefined
}

export function getDb(): Database.Database {
  if (globalThis.__threadsAutoDb) {
    // HMR preserves the connection, but newly added queries still need the latest schema.
    const db = globalThis.__threadsAutoDb
    if ((db.pragma('user_version', { simple: true }) as number) < migrations.length) applySchema(db)
    return db
  }

  mkdirSync(path.dirname(DB_PATH), { recursive: true })
  const db = new Database(DB_PATH)
  applySchema(db)
  globalThis.__threadsAutoDb = db
  return db
}
