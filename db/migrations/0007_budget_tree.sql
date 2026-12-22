-- 예산통제 개편: 관리센터 계층 예산 · 월/연 예산 · 프로젝트 계층과 일정
--  · 관리센터 예산은 센터마다 자기 몫만 저장한다. 상위 센터(XY00)의 예산은 화면에서
--    하위 센터 예산 합계 + 자기 몫(미분류)으로 계산하고, 실적도 같은 규칙으로 합친다.
--    상위 센터에도 전표를 바로 기록할 수 있다(= 미분류 실적).
--  · per: 'm' = 월 예산, 'y' = 연 예산(여행·경조사처럼 몰려서 나가는 비용). 당월은 연 예산 ÷ 12와 비교한다.
--  · 프로젝트 태그는 '여행/오사카'처럼 '/'로 계층을 만든다. '#여행'만 단 전표는 '여행'의 미분류.
--    tag_plans = 프로젝트 일정(선택, 시작일~종료일).
--  · 계정별 예산(budgets)은 화면에서 더 쓰지 않는다. 지난 데이터는 백업과 호환되도록 그대로 둔다.
ALTER TABLE cc_budgets ADD COLUMN per TEXT NOT NULL DEFAULT 'm' CHECK (per IN ('m', 'y'));

CREATE TABLE tag_plans (
  user_id     TEXT NOT NULL REFERENCES users(id),
  tag         TEXT NOT NULL,
  start_date  TEXT NOT NULL,
  end_date    TEXT NOT NULL,
  PRIMARY KEY (user_id, tag),
  CHECK (start_date <= end_date)
);
