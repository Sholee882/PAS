-- 기본 계정 1600의 이름을 '가지급금·선급금'에서 '선급금·선불'로 바꾼다.
-- 카카오페이 머니·PayPal·포인트 같은 선불금을 이 아래 세부계정(1601 …)으로 두고 결제수단으로 표시하면
-- 자금관리의 현금성자산에 들어간다. 이름을 직접 바꾼 계정은 그대로 둔다.
-- updated_at을 올려 다른 기기도 다음 동기화 때 새 이름을 받는다.
UPDATE accounts
   SET name = '선급금·선불',
       updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
 WHERE code = '1600' AND is_system = 1 AND name = '가지급금·선급금';
