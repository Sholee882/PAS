-- 예산통제·프로젝트 태그
--  · 전표 태그: 여행·이사 같은 일시적인 프로젝트를 '#' 없이 JSON 배열로 저장한다 (예: ["제주여행"]).
--    관리센터(반영구 조직)와 달리 전표 단위로 붙고, 한 전표에 여러 개를 달 수 있다.
--  · 관리센터별 월 예산: 그 센터(묶음이면 세부 포함)로 기록된 비용과 비교한다.
--  · 프로젝트 예산: 태그 하나의 총예산(월 단위 아님). 태그가 달린 전표의 비용 합계와 비교한다.
ALTER TABLE journal_entries ADD COLUMN tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array');

CREATE TABLE cc_budgets (
  user_id     TEXT NOT NULL REFERENCES users(id),
  cc          TEXT NOT NULL,
  amount      INTEGER NOT NULL CHECK (amount > 0),
  PRIMARY KEY (user_id, cc),
  FOREIGN KEY (user_id, cc) REFERENCES cost_centers(user_id, code)
);

CREATE TABLE tag_budgets (
  user_id     TEXT NOT NULL REFERENCES users(id),
  tag         TEXT NOT NULL,
  amount      INTEGER NOT NULL CHECK (amount > 0),
  PRIMARY KEY (user_id, tag)
);
