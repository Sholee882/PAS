-- 장부 데이터 초기화 (로그인 정보는 유지)
-- 전표·월마감·예산(계정·관리센터·프로젝트)·비용중심점 배정·계정과목·관리센터·감사 기록을 모두 지우고, 새 코드 체계의 기본 계정과목·관리센터를 다시 넣는다.
-- 사용자·패스키·복구 코드·세션은 그대로라서 다시 로그인하지 않아도 된다.
-- 실행: npx wrangler d1 execute pas --remote --file db/reset-ledger.sql
-- 마이그레이션(0009까지)을 먼저 적용한 뒤 실행한다.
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
  ('1100', '본업', 'P', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1200', '부업', 'P', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1300', '재테크', 'P', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2100', '생활', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2200', '주거', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2300', '차량', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2400', '여가·여행', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2500', '자기계발', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2600', '가족·경조', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2900', '공통', 'C', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))) v;
INSERT INTO accounts (user_id, code, name, cls, is_pay, is_party, default_cc, is_system, updated_at)
SELECT u.id, v.column1, v.column2, v.column3, v.column4, v.column5, v.column6, v.column7, v.column8 FROM users u, (VALUES
  ('1100', '현금', 'A', 1, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1200', '보통예금', 'A', 1, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1300', '정기예금·적금', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1400', '투자자산', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1500', '미수금', 'A', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1600', '선급금·선불', 'A', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1700', '보증금', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1800', '부동산', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('1900', '기타자산', 'A', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2100', '신용카드', 'L', 1, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2200', '미지급비용', 'L', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2300', '차입금', 'L', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('2400', '예수금·선수금', 'L', 0, 1, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('3100', '기초순자산', 'Q', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('4100', '급여', 'R', 0, 0, '1100', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('4200', '상여', 'R', 0, 0, '1100', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('4300', '사업·부수입', 'R', 0, 0, '1200', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('4400', '이자·배당수익', 'R', 0, 0, '1300', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('4500', '평가이익', 'R', 0, 0, '1300', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('4600', '기타수익', 'R', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5100', '식비', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5101', '식사', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5102', '카페·간식', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5200', '주거·통신', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5201', '주거·관리비', 'X', 0, 0, '2200', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5202', '통신비', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5300', '교통', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5301', '교통비', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5302', '자동차', 'X', 0, 0, '2300', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5400', '쇼핑·생활', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5401', '쇼핑', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5402', '생활용품', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5500', '건강·교육', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5501', '의료·건강', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5502', '교육', 'X', 0, 0, '2500', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5600', '여가', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5601', '문화·여가', 'X', 0, 0, '2400', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5602', '여행', 'X', 0, 0, '2400', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5700', '경조·보험', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5701', '경조사', 'X', 0, 0, '2600', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5702', '보험료', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5800', '세금·금융', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5801', '세금·공과', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5802', '이자비용', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5803', '평가손실', 'X', 0, 0, '1300', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5900', '기타', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('5901', '기타비용', 'X', 0, 0, NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))) v;
