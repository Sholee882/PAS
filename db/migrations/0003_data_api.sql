-- 장부 데이터 API용 보강
--   · 월마감 기록에 전표 수(앱 화면의 "전표" 열)를 함께 남긴다
--   · 다른 기기 변경분만 받아 오는 동기화(/api/changes)용 인덱스와 삭제 기록
--   · 역분개 원전표 조회(및 원전표 삭제 시 외래 키 검사)용 인덱스

ALTER TABLE period_closes ADD COLUMN entry_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX ix_je_user_updated ON journal_entries(user_id, updated_at);
CREATE INDEX ix_je_reverses ON journal_entries(reverses_id) WHERE reverses_id IS NOT NULL;
CREATE INDEX ix_accounts_updated ON accounts(user_id, updated_at);
CREATE INDEX ix_cc_updated ON cost_centers(user_id, updated_at);

-- 지운 행의 기록. 동기화할 때 다른 기기에서도 지우도록 알려 준다. 90일 뒤 cron이 정리한다.
CREATE TABLE deleted_rows (
  user_id  TEXT NOT NULL,
  entity   TEXT NOT NULL CHECK (entity IN ('je', 'coa', 'cc')),
  key      TEXT NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (user_id, entity, key)
);
CREATE INDEX ix_deleted_at ON deleted_rows(user_id, at);
