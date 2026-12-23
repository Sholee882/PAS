-- 신규 사용자 기본 데이터. ?1 = users.id, ?2 = 현재 시각(epoch ms)
-- INSERT 문이 두 개이므로 Worker에서는 각각 prepare(...).bind(userId, Date.now()) 한 뒤 env.DB.batch([...])로 함께 실행
-- 코드 체계: 네 자리 숫자 XYZZ. 첫째 자리 = 분류(계정 1 자산 2 부채 3 자본 4 수익 5 비용 / 관리센터 1 책임중심점 2 비용중심점),
-- XY00 = 계정·센터, XYZZ(ZZ = 01~99) = XY00의 세부. 세부가 있는 XY00은 합계용 묶음이다.
-- 처음에는 최소한만 만들고 나머지는 앱에서 추가한다. is_system = 1은 앱이 직접 쓰는 고정 계정(현금·미수금·기초순자산)으로 삭제·사용 중지를 할 수 없다.

INSERT INTO cost_centers (user_id, code, name, type, is_system, created_on, updated_at) VALUES
  (?1, '1100', '본업', 'P', 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '2100', '생활', 'C', 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2);

INSERT INTO accounts (user_id, code, name, cls, is_pay, is_party, default_cc, is_system, created_on, updated_at) VALUES
  (?1, '1100', '현금', 'A', 1, 0, NULL, 1, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '1200', '보통예금', 'A', 1, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '1500', '미수금', 'A', 0, 1, NULL, 1, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '2100', '신용카드', 'L', 1, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '3100', '기초순자산', 'Q', 0, 0, NULL, 1, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '4100', '급여', 'R', 0, 0, '1100', 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '4600', '기타수익', 'R', 0, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '5100', '식비', 'X', 0, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '5200', '주거·통신', 'X', 0, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '5300', '교통', 'X', 0, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '5400', '생활', 'X', 0, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2),
  (?1, '5900', '기타비용', 'X', 0, 0, NULL, 0, date(?2 / 1000, 'unixepoch', '+9 hours'), ?2);
