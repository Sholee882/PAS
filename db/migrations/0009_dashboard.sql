-- 대시보드 배치: 사용자마다 한 행. 행이 없으면 화면의 기본 배치를 쓴다.
--  · layout = 타일 배열(JSON). 순서가 곧 화면 순서이고 PC·휴대폰이 같이 쓴다. 예: [{"type":"num","item":"nw","size":"h","tone":"hero"}]
--  · item이 가리키는 계정·센터·프로젝트가 지워져도 배치는 그대로 두고, 화면에서 '항목 다시 선택'으로 보인다(그래서 외래 키가 없다).
--  · 타일의 모양은 API가 검사한다.
CREATE TABLE dashboards (
  user_id    TEXT PRIMARY KEY REFERENCES users(id),
  layout     TEXT NOT NULL CHECK (json_valid(layout) AND json_type(layout) = 'array'),
  updated_at INTEGER NOT NULL
);
