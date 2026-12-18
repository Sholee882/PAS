-- 계정과목별 아이콘 이름 (화면의 거래 목록 아이콘). 빈 값이면 앱이 기본 아이콘을 쓴다.
ALTER TABLE accounts ADD COLUMN icon TEXT NOT NULL DEFAULT '';
