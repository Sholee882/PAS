-- 예산 및 평가: 비용중심점을 책임중심점에 배정한다 (성과평가 보고서 전용, 전표는 바꾸지 않는다)
--  · 배정한 비용중심점의 비용은 성과평가에서 그 책임중심점의 비용이 된다. 배정하지 않은 비용은 순이익에서 따로 빠진다.
--    책임중심점 이익 합계 − 배정 안 한 비용 = 당기순이익이라, 배정을 바꿔도 손익계산서는 그대로다.
--  · 비용중심점 계층의 어느 단계에서나 배정한다. 하위 센터(XYZZ)는 자기 배정이 없으면 상위(XY00)의 배정을 따른다.
--  · owner = 받는 책임중심점. NULL = 상위가 배정돼 있어도 이 하위 센터는 배정하지 않는다.
--  · 배정은 기간 구분 없이 하나다. 바꾸면 지난 달 성과평가도 새 배정으로 다시 계산된다.
--  · 유형(cc는 비용중심점, owner는 책임중심점)은 API가 검사한다. 센터 유형은 만든 뒤 바뀌지 않는다.
CREATE TABLE cc_assign (
  user_id  TEXT NOT NULL REFERENCES users(id),
  cc       TEXT NOT NULL,
  owner    TEXT,
  PRIMARY KEY (user_id, cc),
  FOREIGN KEY (user_id, cc)    REFERENCES cost_centers(user_id, code),
  FOREIGN KEY (user_id, owner) REFERENCES cost_centers(user_id, code),
  CHECK (owner IS NULL OR owner <> cc)
);
