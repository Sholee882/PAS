-- AI매니저 (증빙 사진 → 전표 초안 대화)
--  · ai_cases   = 증빙 하나의 대화와 전표 초안. 사진은 저장하지 않는다. 30일이 지나면 매일 정리 작업이 지운다.
--  · ai_aliases = 증빙에 적힌 지출수단 이름 → 계정 코드 ("간편페이 1234" → 2100). 한 번 답하면 계속 기억한다.
CREATE TABLE ai_cases (
  user_id     TEXT NOT NULL REFERENCES users(id),
  id          TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  data        TEXT NOT NULL CHECK (json_valid(data)),
  PRIMARY KEY (user_id, id)
);
CREATE INDEX ix_ai_cases_at ON ai_cases(created_at);

CREATE TABLE ai_aliases (
  user_id     TEXT NOT NULL REFERENCES users(id),
  alias       TEXT NOT NULL,
  account     TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, alias),
  FOREIGN KEY (user_id, account) REFERENCES accounts(user_id, code) ON DELETE CASCADE
);
