-- 개인 재무 ERP · Cloudflare D1 스키마 (SQLite 방언)
-- 금액은 모두 원 단위 INTEGER, 날짜는 'YYYY-MM-DD' TEXT, 시각은 UTC epoch 밀리초 INTEGER.
-- 모든 업무 테이블은 user_id를 가지며, Worker는 인증된 사용자의 user_id로만 조회·기록한다.

PRAGMA foreign_keys = ON;

-- 사용자 (Cloudflare Access 등 인증 주체와 1:1)
CREATE TABLE users (
  id          TEXT PRIMARY KEY,                -- 내부 ID (예: UUID)
  auth_sub    TEXT NOT NULL UNIQUE,            -- 인증 주체 식별자 (Access JWT의 sub 또는 email)
  created_at  INTEGER NOT NULL
);

-- 계정과목
CREATE TABLE accounts (
  user_id     TEXT NOT NULL REFERENCES users(id),
  code        TEXT NOT NULL,                   -- '101', '2101' …
  name        TEXT NOT NULL,
  cls         TEXT NOT NULL CHECK (cls IN ('A','L','Q','R','X')),  -- 자산·부채·자본·수익·비용
  is_pay      INTEGER NOT NULL DEFAULT 0 CHECK (is_pay IN (0,1)),   -- 결제수단(현금성자산·카드)
  is_party    INTEGER NOT NULL DEFAULT 0 CHECK (is_party IN (0,1)), -- 거래처별 잔액 관리
  default_cc  TEXT,                            -- 수익·비용 계정의 기본 관리센터
  is_system   INTEGER NOT NULL DEFAULT 0,
  closed      INTEGER NOT NULL DEFAULT 0,
  note        TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, code)
);

-- 관리센터 (원가센터 C / 성과센터 P)
CREATE TABLE cost_centers (
  user_id     TEXT NOT NULL REFERENCES users(id),
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('C','P')),
  is_system   INTEGER NOT NULL DEFAULT 0,
  closed      INTEGER NOT NULL DEFAULT 0,
  note        TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, code)
);

-- 전표 헤더
CREATE TABLE journal_entries (
  id          TEXT PRIMARY KEY,                -- 클라이언트 생성 ID (재시도해도 중복 생성 안 됨)
  user_id     TEXT NOT NULL REFERENCES users(id),
  entry_date  TEXT NOT NULL CHECK (entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  entry_no    TEXT NOT NULL,                   -- '20261216-005'
  kind        TEXT NOT NULL CHECK (kind IN ('exp','inc','xfer','split','settle','manual','open','val','rev')),
  memo        TEXT NOT NULL DEFAULT '',
  reverses_id TEXT REFERENCES journal_entries(id),  -- 역분개(kind='rev')가 취소하는 원 전표
  input_json  TEXT CHECK (input_json IS NULL OR json_valid(input_json)),  -- 간편 입력 원본(f)
  version     INTEGER NOT NULL DEFAULT 1,      -- 낙관적 동시성 제어
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (user_id, entry_no)
);
CREATE INDEX ix_je_user_date ON journal_entries(user_id, entry_date);

-- 전표 행 (Raw 데이터의 한 줄)
CREATE TABLE journal_lines (
  entry_id    TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  line_no     INTEGER NOT NULL,
  user_id     TEXT NOT NULL,
  entry_date  TEXT NOT NULL,                   -- 헤더에서 복사 (보고서 쿼리를 조인 없이 처리)
  account     TEXT NOT NULL,
  dc          TEXT NOT NULL CHECK (dc IN ('D','C')),
  amount      INTEGER NOT NULL CHECK (amount > 0),
  cc          TEXT,                            -- 관리센터 (NULL = 미지정)
  party       TEXT NOT NULL DEFAULT '',
  descr       TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (entry_id, line_no),
  FOREIGN KEY (user_id, account) REFERENCES accounts(user_id, code),
  FOREIGN KEY (user_id, cc)      REFERENCES cost_centers(user_id, code)
);
CREATE INDEX ix_jl_acc_date   ON journal_lines(user_id, account, entry_date);
CREATE INDEX ix_jl_cc_date    ON journal_lines(user_id, cc, entry_date);
CREATE INDEX ix_jl_party      ON journal_lines(user_id, account, party) WHERE party <> '';
CREATE INDEX ix_jl_user_date  ON journal_lines(user_id, entry_date);   -- 마감 이후(미마감 기간) 분개만 읽는 보고서용

-- 월 예산 (비용 계정별)
CREATE TABLE budgets (
  user_id     TEXT NOT NULL REFERENCES users(id),
  account     TEXT NOT NULL,
  amount      INTEGER NOT NULL CHECK (amount > 0),
  PRIMARY KEY (user_id, account),
  FOREIGN KEY (user_id, account) REFERENCES accounts(user_id, code)
);

-- ───────────────────────── 월마감 ─────────────────────────
-- 정정·취소는 항상 새 전표(역분개·정정 분개)로 한다. 그래서 마감한 달의 분개는 다시 바뀌지 않고,
-- 그 달의 계정 잔액을 한 번 계산해 저장해 두면 이후 보고서는 "마감 잔액 + 미마감 기간 분개"만 읽는다.

-- 마감 이력. 마감은 첫 달부터 빈틈없이 이어져야 한다(트리거로 강제).
-- 잠금 기준: 이 테이블에 있는 가장 늦은 period의 말일까지 전표 생성·수정·삭제 불가.
CREATE TABLE period_closes (
  user_id      TEXT NOT NULL REFERENCES users(id),
  period       TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),  -- 'YYYY-MM'
  line_count   INTEGER NOT NULL,               -- 그 달 분개 행 수 (검증용)
  debit_total  INTEGER NOT NULL,
  credit_total INTEGER NOT NULL,
  closed_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, period),
  CHECK (debit_total = credit_total)            -- 그 달 차변 합계 = 대변 합계가 아니면 마감 불가
);

-- 마감 잔액 스냅샷: 마감한 달마다 계정 × 관리센터 × 거래처 단위로
--   그 달 발생액(debit, credit)과 그 달 말까지의 누적 합계(cum_debit, cum_credit)를 저장한다.
--   잔액(차변 기준) = cum_debit − cum_credit. 거래처는 거래처 관리 계정(is_party=1)만 남기고 나머지는 ''.
CREATE TABLE period_balances (
  user_id     TEXT NOT NULL,
  period      TEXT NOT NULL,                   -- 'YYYY-MM'
  account     TEXT NOT NULL,
  cc          TEXT NOT NULL DEFAULT '',        -- 관리센터 ('' = 미지정)
  party       TEXT NOT NULL DEFAULT '',
  debit       INTEGER NOT NULL DEFAULT 0,      -- 당월 차변 발생액
  credit      INTEGER NOT NULL DEFAULT 0,      -- 당월 대변 발생액
  cum_debit   INTEGER NOT NULL,                -- 월말까지 차변 누계
  cum_credit  INTEGER NOT NULL,                -- 월말까지 대변 누계
  PRIMARY KEY (user_id, period, account, cc, party),
  FOREIGN KEY (user_id, period)  REFERENCES period_closes(user_id, period) ON DELETE CASCADE,
  FOREIGN KEY (user_id, account) REFERENCES accounts(user_id, code)
);

-- 마감은 직전 달이 마감된 경우에만 가능하다. 첫 마감은 그 달 이전 분개가 없어야 한다.
CREATE TRIGGER tr_close_contiguous BEFORE INSERT ON period_closes
WHEN NOT (
  (SELECT MAX(period) FROM period_closes WHERE user_id = NEW.user_id)
      IS strftime('%Y-%m', NEW.period || '-01', '-1 month')
  OR (NOT EXISTS (SELECT 1 FROM period_closes WHERE user_id = NEW.user_id)
      AND NOT EXISTS (SELECT 1 FROM journal_lines WHERE user_id = NEW.user_id AND entry_date < NEW.period || '-01'))
)
BEGIN SELECT RAISE(ABORT, 'close_not_contiguous'); END;

-- 마감 취소는 가장 늦은 달부터 한 달씩만
CREATE TRIGGER tr_reopen_latest BEFORE DELETE ON period_closes
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id AND period > OLD.period)
BEGIN SELECT RAISE(ABORT, 'reopen_latest_first'); END;

-- 마감된 달의 전표·분개는 DB 차원에서 생성·수정·삭제를 막는다 (API 검사와 이중 방어)
CREATE TRIGGER tr_je_lock_ins BEFORE INSERT ON journal_entries
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = NEW.user_id AND period >= substr(NEW.entry_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;
CREATE TRIGGER tr_je_lock_upd BEFORE UPDATE ON journal_entries
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id
             AND period >= MIN(substr(OLD.entry_date, 1, 7), substr(NEW.entry_date, 1, 7)))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;
CREATE TRIGGER tr_je_lock_del BEFORE DELETE ON journal_entries
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id AND period >= substr(OLD.entry_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;
CREATE TRIGGER tr_jl_lock_ins BEFORE INSERT ON journal_lines
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = NEW.user_id AND period >= substr(NEW.entry_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;
CREATE TRIGGER tr_jl_lock_upd BEFORE UPDATE ON journal_lines
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id
             AND period >= MIN(substr(OLD.entry_date, 1, 7), substr(NEW.entry_date, 1, 7)))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;
CREATE TRIGGER tr_jl_lock_del BEFORE DELETE ON journal_lines
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id AND period >= substr(OLD.entry_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;

-- 변경 이력 (전표 수정·삭제 감사 추적)
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL,
  entity      TEXT NOT NULL,                   -- 'entry' | 'account' | 'cost_center' | 'budget' | 'period'
  entity_id   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('create','update','delete','close','reopen')),
  before_json TEXT,
  after_json  TEXT,
  at          INTEGER NOT NULL
);
CREATE INDEX ix_audit_entity ON audit_log(user_id, entity, entity_id);

-- 대차 불일치 점검용 뷰 (정상이라면 항상 0행)
CREATE VIEW v_unbalanced AS
SELECT entry_id, user_id,
       SUM(CASE dc WHEN 'D' THEN amount ELSE 0 END) AS debit,
       SUM(CASE dc WHEN 'C' THEN amount ELSE 0 END) AS credit
FROM journal_lines GROUP BY entry_id, user_id
HAVING debit <> credit OR COUNT(*) < 2;

-- Raw 데이터 뷰 (CSV 내보내기와 같은 열 순서)
CREATE VIEW v_raw AS
SELECT l.user_id, l.entry_date AS 일자, e.entry_no AS 전표번호, l.line_no AS 행,
       l.account AS 계정코드, a.name AS 계정과목, l.dc AS 차대, l.amount AS 금액,
       l.cc AS 관리센터코드, c.name AS 관리센터, l.party AS 거래처,
       COALESCE(NULLIF(l.descr,''), e.memo) AS 적요, e.kind AS 유형
FROM journal_lines l
JOIN journal_entries e ON e.id = l.entry_id
LEFT JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
LEFT JOIN cost_centers c ON c.user_id = l.user_id AND c.code = l.cc;
