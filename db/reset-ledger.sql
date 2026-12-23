-- 장부 데이터 초기화 (로그인 정보는 유지)
-- 전표·월마감·예산(계정·관리센터·프로젝트)·비용중심점 배정·AI매니저 대화·계정과목·관리센터·감사 기록을 모두 지우고, 최소 기본 계정과목 12개·관리센터 2개를 다시 넣는다.
-- 사용자·패스키·복구 코드·세션은 그대로라서 다시 로그인하지 않아도 된다.
-- 실행: npx wrangler d1 execute pas --remote --file db/reset-ledger.sql
-- 마이그레이션(0011까지)을 먼저 적용한 뒤 실행한다.
-- ⚠ 되돌릴 수 없다. 실제 데이터가 있으면 먼저 앱의 설정 → JSON 백업 받기로 보관한다.
-- 마감한 달의 전표와 마감 기록은 트리거가 지우지 못하게 막으므로, 잠깐 트리거를 내렸다가 같은 정의로 다시 만든다.

DROP TRIGGER IF EXISTS tr_reopen_latest;
DROP TRIGGER IF EXISTS tr_je_lock_del;
DROP TRIGGER IF EXISTS tr_jl_lock_del;

DELETE FROM period_balances;
DELETE FROM period_closes;
DELETE FROM journal_lines;
DELETE FROM journal_entries;
DELETE FROM budgets;
DELETE FROM cc_budgets;
DELETE FROM tag_budgets;
DELETE FROM tag_plans;
DELETE FROM cc_assign;
DELETE FROM dashboards;
DELETE FROM ai_cases;
DELETE FROM ai_aliases;
DELETE FROM accounts;
DELETE FROM cost_centers;
DELETE FROM deleted_rows;
DELETE FROM audit_log;

CREATE TRIGGER tr_reopen_latest BEFORE DELETE ON period_closes
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id AND period > OLD.period)
BEGIN SELECT RAISE(ABORT, 'reopen_latest_first'); END;
CREATE TRIGGER tr_je_lock_del BEFORE DELETE ON journal_entries
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id AND period >= substr(OLD.entry_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;
CREATE TRIGGER tr_jl_lock_del BEFORE DELETE ON journal_lines
WHEN EXISTS (SELECT 1 FROM period_closes WHERE user_id = OLD.user_id AND period >= substr(OLD.entry_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period_closed'); END;

-- 최소 기본 데이터 (db/seed.sql과 같은 내용, 사용자마다)
INSERT INTO cost_centers (user_id, code, name, type, is_system, created_on, updated_at)
SELECT u.id, v.column1, v.column2, v.column3, 0, date('now', '+9 hours'), CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM users u, (VALUES
  ('1100', '본업', 'P'),
  ('2100', '생활', 'C')) v;
INSERT INTO accounts (user_id, code, name, cls, is_pay, is_party, default_cc, is_system, created_on, updated_at)
SELECT u.id, v.column1, v.column2, v.column3, v.column4, v.column5, v.column6, v.column7, date('now', '+9 hours'), CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM users u, (VALUES
  ('1100', '현금', 'A', 1, 0, NULL, 1),
  ('1200', '보통예금', 'A', 1, 0, NULL, 0),
  ('1500', '미수금', 'A', 0, 1, NULL, 1),
  ('2100', '신용카드', 'L', 1, 0, NULL, 0),
  ('3100', '기초순자산', 'Q', 0, 0, NULL, 1),
  ('4100', '급여', 'R', 0, 0, '1100', 0),
  ('4600', '기타수익', 'R', 0, 0, NULL, 0),
  ('5100', '식비', 'X', 0, 0, NULL, 0),
  ('5200', '주거·통신', 'X', 0, 0, NULL, 0),
  ('5300', '교통', 'X', 0, 0, NULL, 0),
  ('5400', '생활', 'X', 0, 0, NULL, 0),
  ('5900', '기타비용', 'X', 0, 0, NULL, 0)) v;
