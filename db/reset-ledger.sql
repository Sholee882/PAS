-- 장부 데이터 초기화 (로그인 정보는 유지)
-- 전표·월마감·예산·계정과목·관리센터·감사 기록을 모두 지우고, 새 코드 체계의 기본 계정과목·관리센터를 다시 넣는다.
-- 사용자·패스키·복구 코드·세션은 그대로라서 다시 로그인하지 않아도 된다.
-- 실행: npx wrangler d1 execute pas --remote --file db/reset-ledger.sql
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

-- 새 코드 체계 기본 데이터 (db/seed.sql과 같은 내용, 사용자마다)
INSERT INTO cost_centers (user_id, code, name, type, is_system, updated_at)
SELECT u.id, v.column1, v.column2, v.column3, v.column4, v.column5 FROM users u, (VALUES
  ('110', '본업', 'P', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('120', '부업', 'P', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('130', '재테크', 'P', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('210', '생활', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('220', '주거', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('230', '차량', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('240', '여가·여행', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('250', '자기계발', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('260', '가족·경조', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('290', '공통', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))) v;
INSERT INTO accounts (user_id, code, name, cls, is_pay, is_party, default_cc, is_system, updated_at)
SELECT u.id, v.column1, v.column2, v.column3, v.column4, v.column5, v.column6, v.column7, v.column8 FROM users u, (VALUES
  ('110', '현금', 'A', 1, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('120', '보통예금', 'A', 1, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('130', '정기예금·적금', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('140', '투자자산', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('150', '미수금', 'A', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('160', '가지급금·선급금', 'A', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('170', '보증금', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('180', '부동산', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('190', '기타자산', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('210', '신용카드', 'L', 1, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('220', '미지급비용', 'L', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('230', '차입금', 'L', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('240', '예수금·선수금', 'L', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('310', '기초순자산', 'Q', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('410', '급여', 'R', 0, 0, '110', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('420', '상여', 'R', 0, 0, '110', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('430', '사업·부수입', 'R', 0, 0, '120', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('440', '이자·배당수익', 'R', 0, 0, '130', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('450', '평가이익', 'R', 0, 0, '130', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('460', '기타수익', 'R', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('510', '식비', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('511', '식사', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('512', '카페·간식', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('520', '주거·통신', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('521', '주거·관리비', 'X', 0, 0, '220', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('522', '통신비', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('530', '교통', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('531', '교통비', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('532', '자동차', 'X', 0, 0, '230', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('540', '쇼핑·생활', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('541', '쇼핑', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('542', '생활용품', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('550', '건강·교육', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('551', '의료·건강', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('552', '교육', 'X', 0, 0, '250', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('560', '여가', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('561', '문화·여가', 'X', 0, 0, '240', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('562', '여행', 'X', 0, 0, '240', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('570', '경조·보험', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('571', '경조사', 'X', 0, 0, '260', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('572', '보험료', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('580', '세금·금융', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('581', '세금·공과', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('582', '이자비용', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('583', '평가손실', 'X', 0, 0, '130', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('590', '기타', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('591', '기타비용', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))) v;
