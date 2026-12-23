-- 계정과목·관리센터의 생성일과 사용 중지일 (YYYY-MM-DD)
--  · created_on = 만든 날. 기록·표시용이고, 이보다 앞선 날짜의 전표도 입력할 수 있다.
--  · closed_on  = 사용 중지일. NULL이면 사용 중. 중지일부터 입력 목록에서 숨기고, 중지일보다 뒤 날짜의 전표에는 쓸 수 없다(역분개 제외).
--  · 기존 closed(0/1) 열은 API가 closed_on에 맞춰 함께 적는다.
--  · is_system = 앱이 직접 쓰는 고정 계정(현금·미수금·기초순자산). 이 셋만 삭제·사용 중지를 할 수 없다.
ALTER TABLE accounts ADD COLUMN created_on TEXT;
ALTER TABLE accounts ADD COLUMN closed_on TEXT;
ALTER TABLE cost_centers ADD COLUMN created_on TEXT;
ALTER TABLE cost_centers ADD COLUMN closed_on TEXT;

-- 기존 행: 생성 기록(감사 기록)이 있으면 그날, 없으면 마지막 수정일(한국 시간)
UPDATE accounts SET created_on = date(COALESCE((SELECT MIN(at) FROM audit_log g WHERE g.user_id = accounts.user_id
    AND g.entity = 'account' AND g.entity_id = accounts.code AND g.action = 'create'), updated_at) / 1000, 'unixepoch', '+9 hours'),
  is_system = CASE WHEN code IN ('1100', '1500', '3100') THEN 1 ELSE 0 END;
UPDATE cost_centers SET created_on = date(COALESCE((SELECT MIN(at) FROM audit_log g WHERE g.user_id = cost_centers.user_id
    AND g.entity = 'cost_center' AND g.entity_id = cost_centers.code AND g.action = 'create'), updated_at) / 1000, 'unixepoch', '+9 hours'),
  is_system = 0;

-- 이미 사용 중지한 항목: 마지막 수정일과 마지막으로 쓴 전표 날짜 중 늦은 날
UPDATE accounts SET closed_on = MAX(date(updated_at / 1000, 'unixepoch', '+9 hours'),
  COALESCE((SELECT MAX(entry_date) FROM journal_lines l WHERE l.user_id = accounts.user_id AND l.account = accounts.code), '')) WHERE closed = 1 AND is_system = 0;
UPDATE accounts SET closed = 0 WHERE is_system = 1;
UPDATE cost_centers SET closed_on = MAX(date(updated_at / 1000, 'unixepoch', '+9 hours'),
  COALESCE((SELECT MAX(entry_date) FROM journal_lines l WHERE l.user_id = cost_centers.user_id AND l.cc = cost_centers.code), '')) WHERE closed = 1;
